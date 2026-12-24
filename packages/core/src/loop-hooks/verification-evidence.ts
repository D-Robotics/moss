import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import { splitRawSegments } from '@rdk-moss/foundation/safety/exec-capable-read.js';
import { detectShellWriteTargets } from '@rdk-moss/foundation/safety/shell-write-detect.js';
import { isFileMutationTool } from '../tools/tool-classes.js';

export type VerificationCheck = 'format' | 'lint' | 'typecheck' | 'test' | 'check' | 'build';

export interface VerificationCall {
  name: string;
  input: Record<string, unknown>;
  isError: boolean;
  outcome?: ContentBlock['outcome'];
  verification?: ContentBlock['verification'];
}

/** A replay or an approval decision proves nothing about this edit. */
export function executed(outcome?: ContentBlock['outcome']): boolean {
  return outcome === undefined || outcome === 'ok' || outcome === 'error';
}

export interface RecordedCall extends VerificationCall {
  resultText: string;
}

function toolResultText(block: { content?: unknown }): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('\n');
  }
  return '';
}

/** Chronological tool calls with their results (paired by tool_use_id). */
export function collectCalls({
  messages,
  totalToolCalls,
}: {
  messages: readonly Message[];
  totalToolCalls?: number;
}): RecordedCall[] {
  if (totalToolCalls === 0) return [];
  const results = new Map<string, ContentBlock>();
  for (const { role, content } of messages) {
    if (role !== 'user' || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === 'tool_result' && block.tool_use_id) results.set(block.tool_use_id, block);
    }
  }
  const calls: RecordedCall[] = [];
  for (const { role, content } of messages) {
    if (role !== 'assistant' || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type !== 'tool_use' || !block.name) continue;
      const result = block.id ? results.get(block.id) : undefined;
      calls.push({
        name: block.name,
        input: block.input ?? {},
        resultText: result ? toolResultText(result) : '',
        isError:
          !result ||
          !!result.is_error ||
          ('isError' in result && result.isError === true) ||
          !executed(result.outcome) ||
          !!result.aborted ||
          !!result._synthetic ||
          result.outcome === 'error',
        ...(result?.outcome ? { outcome: result.outcome } : {}),
        ...(result?.verification ? { verification: result.verification } : {}),
      });
    }
  }
  return totalToolCalls === undefined ? calls : calls.slice(-totalToolCalls);
}

export function isMutation({ name, input }: VerificationCall): boolean {
  if (isFileMutationTool(name) || name === 'device_file_write' || name === 'delete_file')
    return true;
  if ((name !== 'exec' && name !== 'shell') || typeof input.command !== 'string') return false;
  return writes(input.command);
}

function writes(command: string): boolean {
  return (
    detectShellWriteTargets(command, process.cwd()).targets.length > 0 ||
    /^(?:git\s+(?:apply|am|checkout|restore|mv|rm)|prettier\b.*--write|eslint\b.*--fix|npm\s+run\s+(?:format|lint:fix)\b(?!:check))/.test(
      command.trim()
    )
  );
}

// Classify executable positions only. An echo, background job or command
// whose failure can be masked by the shell is not evidence of a passing test.
function commands(command: string): string[] {
  // Merging stdout/stderr changes only the output destination. Other shell
  // operators may hide a failure. Only a successful && chain proves each step.
  const text = command.replace(/(?:^|\s)[12]>&[12](?=\s|$)/g, ' ');
  if (/[;&|\n()`]/.test(text.replaceAll('&&', ''))) return [];
  return splitRawSegments(text).map((part) =>
    part.trim().replace(/^(?:\w+=\S+\s+)*(?:npx\s+(?:--no-install\s+)?)?/, '')
  );
}

function checkKinds(cmd: string): VerificationCheck[] {
  if (/(?:^|\s)(?:--(?:version|help|showConfig|listFilesOnly)|-[hv])(?:\s|$)/.test(cmd)) return [];
  if (/^npm\s+run\s+verify(?:\s|$)/.test(cmd))
    return ['check', 'format', 'lint', 'typecheck', 'test'];
  if (/^npm\s+run\s+check(?:\s|$)/.test(cmd)) return ['check', 'format', 'lint', 'typecheck'];
  if (/^(?:npm\s+run\s+format:check\b|prettier\b.*--check\b)/.test(cmd)) return ['format'];
  if (/^(?:npm\s+run\s+lint\b(?!:fix)|eslint\b(?!.*--fix))/.test(cmd)) return ['lint'];
  if (/^(?:npm\s+run\s+typecheck\b|tsc\b)/.test(cmd)) return ['typecheck'];
  if (
    /^(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?build|make\s+build|cargo\s+build|go\s+build)\b/.test(
      cmd
    )
  )
    return ['build'];
  if (
    /^(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test(?::[\w-]+)?|npm\s+t|node\s+--test|(?:python3?\s+-m\s+)?pytest|python3?\s+-m\s+unittest|vitest|jest|mocha|(?:go|cargo|make)\s+test)(?:\s|$)/.test(
      cmd
    ) ||
    /^node\s+\S*(?:test|\.spec)\S*\.[cm]?js(?:\s|$)/.test(cmd)
  )
    return ['test'];
  return [];
}

export function checksForCommand(command: string): VerificationCheck[] {
  return [...new Set(commands(command).flatMap(checkKinds))];
}

function testKey({ name, input }: VerificationCall, command: string): string {
  const file = name === 'run_tests' && typeof input.file === 'string' ? input.file.trim() : '';
  const path =
    file ||
    /^(?:node(?:\s+--test)?|(?:python3?\s+-m\s+)?(?:pytest|unittest))\s+([^\s-]\S*)$/.exec(
      command
    )?.[1];
  const target = path ? ['file', path.replace(/^\.\//, '')] : ['command', command || '<suite>'];
  return JSON.stringify([name === 'device_exec', input.cwd, ...target]);
}

/** Per-run semantics shared by the completion gate and the CLI. A write expires
 * green checks. A red test remains open until its own target passes. */
export class VerificationEvidence {
  readonly checks = new Map<VerificationCheck, boolean>();
  private readonly openFailures = new Set<string>();

  get failed(): boolean {
    return this.openFailures.size > 0 || [...this.checks.values()].includes(false);
  }

  observe(call: VerificationCall): boolean {
    const { name, input, outcome, verification } = call;
    if (!executed(outcome)) return false;
    const passed =
      !call.isError && outcome !== 'error' && (!verification || verification === 'passed');
    const changed = isMutation(call);
    if (changed) {
      // Even a failed shell chain may already have modified the workspace.
      for (const [key, ok] of this.checks) if (ok) this.checks.delete(key);
    }
    if (name !== 'run_tests' && name !== 'exec' && name !== 'shell' && name !== 'device_exec')
      return false;
    if (input.run_in_background === true) return false;
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const parts = commands(command);
    const chain = name !== 'run_tests' && parts.length > 1;
    // In a successful chain any check before the *last* mutation is stale.
    // Do not infer verification from a command that mixes a check with a write.
    let lastWrite = changed ? parts.length - 1 : -1;
    while (lastWrite >= 0 && !writes(parts[lastWrite]!)) lastWrite--;
    const steps = changed && lastWrite < 0 ? [] : parts.slice(lastWrite + 1);
    const kinds: VerificationCheck[] = name === 'run_tests' ? ['test'] : steps.flatMap(checkKinds);
    if (!kinds.length) {
      return (
        passed &&
        steps.some((cmd) =>
          /^(?:cat|head|tail|less|ls|stat|diff|git\s+(?:diff|status|show)|moss\s+(?:verify|check|bench))\b/.test(
            cmd
          )
        )
      );
    }
    // A red chain has one exit code. Never infer which step failed or
    // clear a failure in another directory based on the same file name.
    if (chain || kinds.includes('test')) {
      const key = testKey(call, chain || name === 'run_tests' ? command : (steps[0] ?? command));
      if (passed) {
        this.openFailures.delete(key);
        if (chain && !parts.some((part) => /^(?:cd|pushd|popd)\b/.test(part))) {
          for (const step of steps)
            if (checkKinds(step).includes('test')) this.openFailures.delete(testKey(call, step));
        }
      } else if (verification !== 'blocked') this.openFailures.add(key);
    }
    if (!chain || passed) for (const kind of kinds) this.checks.set(kind, passed);
    return passed;
  }
}
