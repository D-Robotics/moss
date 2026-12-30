import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import {
  blockedVerificationCommands,
  informationalCommand,
  isPythonTestRunner,
  verificationCommands,
} from '@rdk-moss/foundation/utils/verification-commands.js';
import { detectShellWriteTargets } from '@rdk-moss/foundation/safety/shell-write-detect.js';
import { isFileMutationTool } from '../tools/tool-classes.js';

export type VerificationCheck =
  | 'format'
  | 'lint'
  | 'typecheck'
  | 'test'
  | 'check'
  | 'build'
  | 'script';

export interface VerificationCall {
  id?: string;
  name: string;
  input: Record<string, unknown>;
  isError: boolean;
  outcome?: ContentBlock['outcome'];
  verification?: ContentBlock['verification'];
  receipt?: ContentBlock['receipt'];
}

/** A replay or an approval decision proves nothing about this edit. */
export function executed(outcome?: ContentBlock['outcome']): boolean {
  return outcome === undefined || outcome === 'ok' || outcome === 'error';
}

export interface RecordedCall extends VerificationCall {
  resultText: string;
}

export function toolResultText(block: { content?: unknown }): string {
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
        id: block.id,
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
        ...(result?.receipt ? { receipt: result.receipt } : {}),
      });
    }
  }
  return totalToolCalls === undefined ? calls : calls.slice(-totalToolCalls);
}

export function isMutation({ name, input, receipt }: VerificationCall): boolean {
  if (receipt?.changes?.length) return true;
  if (isFileMutationTool(name) || name === 'device_file_write' || name === 'delete_file')
    return true;
  if (
    (name !== 'exec' && name !== 'shell' && name !== 'device_exec') ||
    typeof input.command !== 'string'
  )
    return false;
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
  cmd = cmd.replace(/^(?:\.\/)?node_modules\/\.bin\//, '');
  if (/^npm\s+run\s+verify(?:\s|$)/.test(cmd))
    return ['check', 'format', 'lint', 'typecheck', 'test'];
  if (/^npm\s+run\s+check(?:\s|$)/.test(cmd)) return ['check', 'format', 'lint', 'typecheck'];
  if (/^(?:npm\s+run\s+format:check\b|prettier\b.*--check\b)/.test(cmd)) return ['format'];
  if (
    /^(?:(?:npm|yarn|pnpm|bun) (?:run )?lint\b(?!:fix)|eslint\b(?!.*--fix)|golangci-lint run\b|(?:biome|ruff) check\b(?!.*--(?:fix|write)))/.test(
      cmd
    )
  )
    return ['lint'];
  if (/^(?:(?:npm|yarn|pnpm|bun) (?:run )?(?:typecheck|check:types)\b|tsc(?:\s|$))/.test(cmd))
    return ['typecheck'];
  if (
    /^(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?build|(?:make|cargo|go|gradle) build|cmake --build|mvn package)\b/.test(
      cmd
    )
  )
    return ['build'];
  if (
    isPythonTestRunner(cmd) ||
    /^python(?:3(?:\.\d+)?)?(?:\s+-[BEIus]+)*\s+(?!-)[^\s$|;&`]+\.py\s+(?:--)?self-?test(?:\s|$)/.test(
      cmd
    ) ||
    /^(?:(?:npm|yarn|pnpm|bun) (?:run )?(?:[\w-]+:)*(?:test|verify)(?::[\w-]+)*|npm t|node --test|vitest|jest|mocha|(?:go|cargo|make|mvn|gradle|playwright) test)(?:\s|$)/.test(
      cmd
    ) ||
    /^node\s+\S*(?:test|\.spec)\S*\.[cm]?js(?:\s|$)/.test(cmd) ||
    /^python(?:3(?:\.\d+)?)?(?:\s+-[BEIus]+)*\s+(?!-)(?:[^\s$|;&\x60]*\/)?(?:(?:check|verify|test)(?:_[\w-]+)?|[\w-]+_test)\.py(?:\s|$)/.test(
      cmd
    )
  )
    return ['test'];
  return [];
}

/** Classification only. Never reconstruct a command from the decoded words. */
export function analyzeVerificationCommand(command: string) {
  const parts = verificationCommands(command);
  return {
    steps: parts.map((part) => part.words),
    checks: [...new Set(parts.flatMap(({ text }) => checkKinds(text)))],
  };
}

export function checksForCommand(command: string): VerificationCheck[] {
  return analyzeVerificationCommand(command).checks;
}

function normalizedWords(words: string[]) {
  const index = words[0] === 'node' && words[1] === '--test' ? 2 : 1;
  if ((words[0] === 'node' || words[0] === 'cd') && words.length === index + 1)
    return [...words.slice(0, index), words[index]!.replace(/^\.\/(?=[^/-])/, '')];
  return words;
}

/** Per-run semantics shared by the completion gate and the CLI. A write expires
 * green checks. A red test remains open until its own target passes. */
export class VerificationEvidence {
  constructor(private readonly workspaceDir?: string) {}

  // A smoke run proves only that one edited entry point exited successfully.
  // Never infer test coverage from arbitrary shell output or from the filename.
  private edit?: VerificationCall['receipt'];
  private ambiguousEdit = false;

  private rememberEdit(call: VerificationCall, passed: boolean) {
    const r = call.receipt;
    const files = r?.changes;
    if (
      !passed ||
      !r?.dispatched ||
      !r.mutating ||
      r.status !== 'succeeded' ||
      !call.id ||
      r.toolCallId !== call.id ||
      r.toolName !== call.name ||
      r.mutationOutcome ||
      r.denial ||
      !['write_file', 'edit_file', 'apply_patch'].includes(call.name) ||
      files?.length !== 1 ||
      !files[0]?.afterVersion ||
      files[0].source ||
      !['create', 'update'].includes(files[0].kind) ||
      (this.edit && this.edit.changes?.[0]?.path !== files[0].path)
    ) {
      this.ambiguousEdit = true;
    }
    this.edit = r;
  }

  private runsEditedScript(call: VerificationCall, words: string[]) {
    const { receipt: r, input, name } = call;
    const edit = this.edit;
    if (
      !edit ||
      this.ambiguousEdit ||
      name !== 'exec' ||
      input.cwd !== undefined ||
      input.runInBackground ||
      input.background ||
      input.wait === false ||
      !r?.dispatched ||
      !call.id ||
      r.toolCallId !== call.id ||
      r.toolName !== name ||
      r.target !== 'local' ||
      r.backgroundId ||
      r.mutationOutcome ||
      r.denial ||
      r.runId !== edit.runId ||
      r.sessionKey !== edit.sessionKey ||
      r.taskId !== edit.taskId ||
      !(r.turn > edit.turn) ||
      !['succeeded', 'failed'].includes(r.status) ||
      !Number.isInteger(r.exitCode)
    )
      return false;
    const [launcher, ...args] = words;
    const python = /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(launcher ?? '');
    if (!python && !/^node(?:\.exe)?$/i.test(launcher ?? '')) return false;
    if (python && args[0] === '-B') args.shift();
    const file = args[0];
    if (
      !file ||
      !/^[\p{L}\p{N}_.][\p{L}\p{N}_./-]*$/u.test(file) ||
      file.split('/').includes('..') ||
      !(python ? file.endsWith('.py') : /\.[cm]?js$/.test(file))
    )
      return false;
    return edit.changes?.[0]?.path === file.replace(/^\.\//, '');
  }

  readonly checks = new Map<VerificationCheck, boolean>();
  /** Index into this run's structured tool results, including a still-open failure. */
  readonly sources = new Map<VerificationCheck, number>();
  maskedExit = false;
  /** A masked check calls for a direct retry, not a fabricated test failure. */
  readonly maskedChecks = new Set<VerificationCheck>();
  private readonly openFailures = new Map<
    string,
    { ordinal: number; kinds: VerificationCheck[] }
  >();

  get pendingCalls(): number[] {
    return [...new Set([...this.openFailures.values()].map(({ ordinal }) => ordinal))];
  }

  /** A green check on B cannot supply the evidence for a still-failing A. */
  get results() {
    const results = new Map<VerificationCheck, { ordinal: number; passed: boolean }>();
    for (const [kind, passed] of this.checks)
      results.set(kind, { ordinal: this.sources.get(kind)!, passed });
    for (const { ordinal, kinds } of this.openFailures.values())
      for (const kind of kinds) results.set(kind, { ordinal, passed: false });
    return results;
  }

  get failed(): boolean {
    return this.openFailures.size > 0 || [...this.checks.values()].includes(false);
  }

  observe(call: VerificationCall, ordinal = 0): boolean {
    const { name, input, outcome, verification } = call;
    if (!executed(outcome)) return false;
    const remote = name === 'device_exec' ? call.receipt : undefined;
    const passed =
      (!remote || (remote.status === 'succeeded' && remote.exitCode === 0)) &&
      !call.isError &&
      outcome !== 'error' &&
      (!verification || verification === 'passed');
    const changed = isMutation(call);
    if (changed) {
      this.rememberEdit(call, passed);
      this.maskedExit = false;
      // Even a failed shell chain may already have modified the workspace.
      for (const [key, ok] of this.checks)
        if (ok) {
          this.checks.delete(key);
          this.sources.delete(key);
        }
    }
    if (
      remote &&
      (!remote.dispatched ||
        remote.backgroundId ||
        (remote.status !== 'succeeded' && remote.status !== 'failed'))
    )
      return false;
    if (name === 'diagnostics') {
      const receipt = call.receipt;
      if (!receipt?.dispatched || receipt.status === 'replayed') return false;
      let checked = false;
      for (const { kind, status, exitCode } of receipt.diagnosticChecks ?? []) {
        if (status === 'unknown') continue;
        const ok = status === 'passed' && exitCode === 0;
        if (
          ok &&
          (!passed ||
            receipt.status !== 'succeeded' ||
            receipt.verification !== 'passed' ||
            receipt.exitCode !== 0 ||
            (Array.isArray(input.paths) && input.paths.length))
        )
          continue;
        const key = JSON.stringify([name, receipt.target, kind]);
        if (ok) this.openFailures.delete(key);
        else this.openFailures.set(key, { ordinal, kinds: [kind] });
        this.checks.set(kind, ok);
        if (ok) this.maskedChecks.delete(kind);
        this.sources.set(kind, ordinal);
        checked = true;
      }
      return checked && passed;
    }
    if (name !== 'run_tests' && name !== 'exec' && name !== 'shell' && name !== 'device_exec')
      return false;
    if (input.run_in_background === true) return false;
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const runner = name === 'run_tests';
    const parts = runner && input.file ? [] : verificationCommands(command);
    // A masked exit cannot clear a failure.
    if (command && !parts.length && !(runner && input.file)) {
      this.maskedExit = true;
      const masked = blockedVerificationCommands(command).flatMap(checkKinds);
      for (const kind of masked) this.maskedChecks.add(kind);
      if (runner && !passed) {
        // A rejected command never ran. Require its check category on retry,
        // without recording a failed test for e.g. a piped typecheck.
        const kinds = verification === 'blocked' ? masked : [];
        if (!kinds.length) kinds.push('test');
        for (const kind of kinds) {
          this.checks.set(kind, false);
          this.sources.set(kind, ordinal);
        }
      }
      return false;
    }
    let lastWrite = changed ? parts.length - 1 : -1;
    while (lastWrite >= 0 && !writes(parts[lastWrite]!.text)) lastWrite--;
    if (changed && lastWrite < 0) return false;
    const scope: string[][] = [];
    const keyFor = (target: unknown) =>
      JSON.stringify([name === 'device_exec', remote?.target, input.cwd, scope, target]);
    const checks: { key: string; kinds: VerificationCheck[] }[] = [];
    let inspected = false;
    for (const [index, { text, words }] of parts.entries()) {
      if (!text || /^(?:cd|pushd|popd|export|unset|source|set)(?:\s|$)/.test(text)) {
        // A direct retry starts in the same local workspace. Only elide a
        // literal leading cd, never a device path, expansion or nested scope.
        if (
          index === 0 &&
          parts.length === 2 &&
          name !== 'device_exec' &&
          input.cwd === undefined &&
          words.length === 2 &&
          words[0] === 'cd' &&
          words[1] === this.workspaceDir &&
          /^\/[\p{L}\p{N}_./ -]*$/u.test(words[1])
        )
          continue;
        scope.push(normalizedWords(words));
        continue;
      }
      if (index <= lastWrite || informationalCommand(text)) continue;
      if (
        /^(?:cat|head|tail|less|ls|stat|diff|git\s+(?:diff|status|show)|moss\s+(?:verify|check|bench))\b/.test(
          text
        )
      ) {
        inspected = true;
        continue;
      }
      const kinds = checkKinds(text);
      if (
        runner &&
        !kinds.length &&
        !/^(?:echo|printf|pwd|true|:)(?:\s|$)/.test(text) &&
        !writes(text)
      )
        kinds.push('test');
      if (kinds.length) checks.push({ key: keyFor(normalizedWords(words)), kinds });
    }
    // A host test runner can use an arbitrary reporter, a single file, or a suite.
    if (runner && !checks.length) {
      const file = typeof input.file === 'string' ? input.file.trim().replace(/^\.\//, '') : '';
      const target = file && !file.endsWith('.py') ? ['node', '--test', file] : { file, command };
      checks.push({ key: keyFor(target), kinds: ['test'] });
    }
    if (!checks.length && parts.length === 1 && this.runsEditedScript(call, parts[0]!.words)) {
      const ok = passed && call.receipt?.exitCode === 0 && call.receipt.status === 'succeeded';
      this.checks.set('script', ok);
      this.sources.set('script', ordinal);
      const key = keyFor(parts[0]!.words);
      if (ok) this.openFailures.delete(key);
      else this.openFailures.set(key, { ordinal, kinds: ['script'] });
      return ok;
    }
    if (!checks.length) return passed && inspected;

    // A failed && chain requires proof of each check, never replay of a mutation.
    for (const { key, kinds } of checks) {
      for (const kind of kinds) {
        this.checks.set(kind, passed);
        if (passed) this.maskedChecks.delete(kind);
        this.sources.set(kind, ordinal);
      }
      if (passed) this.openFailures.delete(key);
      else if (verification !== 'blocked') this.openFailures.set(key, { ordinal, kinds });
    }
    return passed;
  }
}
