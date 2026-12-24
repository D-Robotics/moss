import type { ContentBlock } from '@rdk-moss/contracts/messages.js';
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

export function isMutation({ name, input }: VerificationCall): boolean {
  if (isFileMutationTool(name) || name === 'device_file_write' || name === 'delete_file')
    return true;
  if ((name !== 'exec' && name !== 'shell') || typeof input.command !== 'string') return false;
  return (
    detectShellWriteTargets(input.command, process.cwd()).targets.length > 0 ||
    /^(?:git\s+(?:apply|am|checkout|restore|mv|rm)|prettier\b.*--write|eslint\b.*--fix|npm\s+run\s+(?:format|lint:fix)\b(?!:check))/.test(
      input.command.trim()
    )
  );
}

// Classify executable positions only. An echo, background job or command
// whose failure can be masked by the shell is not evidence of a passing test.
function commands(command: string): string[] {
  if (/[;&|\n]/.test(command.replaceAll('&&', ''))) return [];
  return splitRawSegments(command).map((part) =>
    part.trim().replace(/^(?:\w+=\S+\s+)*(?:npx\s+)?/, '')
  );
}

function checkKinds(cmd: string): VerificationCheck[] {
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
    if (isMutation(call) && passed) {
      for (const [key, ok] of this.checks) if (ok) this.checks.delete(key);
      return false;
    }
    if (name !== 'run_tests' && name !== 'exec' && name !== 'shell' && name !== 'device_exec')
      return false;
    if (input.run_in_background === true) return false;
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const parts = commands(command);
    const kinds: VerificationCheck[] = name === 'run_tests' ? ['test'] : parts.flatMap(checkKinds);
    if (!kinds.length) {
      return (
        passed &&
        parts.some((cmd) =>
          /^(?:cat|head|tail|less|ls|stat|diff|git\s+(?:diff|status|show)|moss\s+(?:verify|check|bench))\b/.test(
            cmd
          )
        )
      );
    }
    // A failed chain reports one exit code. Track the chain, without
    // attributing its failure to later commands that may never have run.
    const chain = name !== 'run_tests' && parts.length > 1;
    if (chain || kinds.includes('test')) {
      const key = testKey(call, command);
      if (passed) this.openFailures.delete(key);
      else if (verification !== 'blocked') this.openFailures.add(key);
    }
    if (!chain || passed) for (const kind of kinds) this.checks.set(kind, passed);
    return passed;
  }
}
