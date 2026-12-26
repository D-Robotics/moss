import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import {
  blockedVerificationCommands,
  informationalCommand,
  verificationCommands,
} from '@rdk-moss/foundation/utils/verification-commands.js';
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

/** A call ID identifies one result within its assistant batch, not the whole run. */
export function collectCalls({
  messages,
  totalToolCalls,
}: {
  messages: readonly Message[];
  totalToolCalls?: number;
}): RecordedCall[] {
  if (totalToolCalls === 0) return [];
  const calls: RecordedCall[] = [];
  for (const [index, { role, content }] of messages.entries()) {
    if (role !== 'assistant' || !Array.isArray(content)) continue;
    // Parallel tools may finish out of order or in separate result messages.
    // undefined awaits a receipt. null marks an ambiguous ID for the whole batch.
    const results = new Map<string, ContentBlock | null | undefined>();
    for (const block of content) {
      if (block.type === 'tool_use' && block.id) {
        results.set(block.id, results.has(block.id) ? null : undefined);
      }
    }
    for (let i = index + 1; i < messages.length && messages[i].role === 'user'; i++) {
      const parts = messages[i].content;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        const id = part.tool_use_id;
        if (part.type !== 'tool_result' || !id || !results.has(id)) continue;
        results.set(id, results.get(id) === undefined ? part : null);
      }
    }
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

function checkKinds(cmd: string): VerificationCheck[] {
  if (informationalCommand(cmd)) return [];
  if (/^npm\s+run\s+verify(?:\s|$)/.test(cmd))
    return ['check', 'format', 'lint', 'typecheck', 'test'];
  if (/^npm\s+run\s+check(?:\s|$)/.test(cmd)) return ['check', 'format', 'lint', 'typecheck'];
  if (/^(?:npm\s+run\s+format:check\b|prettier\b.*--check\b)/.test(cmd)) return ['format'];
  if (/^(?:npm\s+run\s+lint\b(?!:fix)|eslint\b(?!.*--fix))/.test(cmd)) return ['lint'];
  if (/^(?:npm\s+run\s+typecheck\b|tsc(?:\s|$))/.test(cmd)) return ['typecheck'];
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
  return [...new Set(verificationCommands(command).flatMap(checkKinds))];
}

function testKey({ name, input }: VerificationCall, command: string, scope: string[]): string {
  const file = name === 'run_tests' && typeof input.file === 'string' ? input.file.trim() : '';
  const target = file
    ? [file.endsWith('.py') ? 'python-file' : 'node --test', file.replace(/^\.\//, '')]
    : ['command', command || '<suite>'];
  const node = /^(node(?: --test)?) (?:\.\/)?([^\s-]\S*)$/.exec(command);
  return JSON.stringify([name === 'device_exec', input.cwd, scope, node ? node.slice(1) : target]);
}

/** Per-run semantics shared by the completion gate and the CLI. A write expires
 * green checks. A red test remains open until its own target passes. */
export class VerificationEvidence {
  readonly checks = new Map<VerificationCheck, boolean>();
  maskedExit = false;
  private readonly openFailures = new Map<string, number>();

  get pendingCalls(): number[] {
    return [...new Set(this.openFailures.values())];
  }

  get failed(): boolean {
    return this.openFailures.size > 0 || [...this.checks.values()].includes(false);
  }

  observe(call: VerificationCall, ordinal = 0): boolean {
    const { name, input, outcome, verification } = call;
    if (!executed(outcome)) return false;
    const passed =
      !call.isError && outcome !== 'error' && (!verification || verification === 'passed');
    const changed = isMutation(call);
    if (changed) {
      this.maskedExit = false;
      // Even a failed shell chain may already have modified the workspace.
      for (const [key, ok] of this.checks) if (ok) this.checks.delete(key);
    }
    if (name !== 'run_tests' && name !== 'exec' && name !== 'shell' && name !== 'device_exec')
      return false;
    if (input.run_in_background === true) return false;
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const runner = name === 'run_tests';
    const parts = runner && input.file ? [] : verificationCommands(command);
    // A pipeline, a background job, or a command list cannot prove its
    // components succeeded. Never use a green legacy receipt to clear a failure.
    if (command && !parts.length && !(runner && input.file)) {
      this.maskedExit = true;
      if (runner && !passed) {
        // A rejected command never ran. Require its check category on retry,
        // without recording a failed test for e.g. a piped typecheck.
        const kinds =
          verification === 'blocked'
            ? blockedVerificationCommands(command).flatMap(checkKinds)
            : [];
        if (!kinds.length) kinds.push('test');
        for (const kind of kinds) this.checks.set(kind, false);
      }
      return false;
    }
    let lastWrite = changed ? parts.length - 1 : -1;
    while (lastWrite >= 0 && !writes(parts[lastWrite]!)) lastWrite--;
    if (changed && lastWrite < 0) return false;
    const steps = parts.slice(lastWrite + 1);
    // A test is scoped by the directory operations before it. Preserve their
    // order (including any before the edit), without keying on unrelated reads.
    let scope: string[] = [];
    const checks: { step: string; kinds: VerificationCheck[]; scope: string[] }[] = [];
    for (const [index, step] of parts.entries()) {
      if (/^(?:cd|pushd|popd)\b/.test(step)) scope = [...scope, step];
      if (index <= lastWrite) continue;
      const kinds = checkKinds(step);
      if (kinds.length) checks.push({ step, kinds, scope });
    }
    // A host test runner can use an arbitrary reporter, a single file, or a suite.
    if (runner && !checks.length) checks.push({ step: parts.join(' && '), kinds: ['test'], scope });
    if (!checks.length)
      return (
        passed &&
        steps.some((cmd) =>
          /^(?:cat|head|tail|less|ls|stat|diff|git\s+(?:diff|status|show)|moss\s+(?:verify|check|bench))\b/.test(
            cmd
          )
        )
      );

    // A failed && chain cannot tell us which checks actually ran. Require
    // proof of each check, never a replay of an earlier mutation.
    for (const { step, kinds, scope } of checks) {
      for (const kind of kinds) this.checks.set(kind, passed);
      if (!kinds.includes('test')) continue;
      const key = testKey(call, step, scope);
      if (passed) this.openFailures.delete(key);
      else if (verification !== 'blocked') this.openFailures.set(key, ordinal);
    }
    return passed;
  }
}
