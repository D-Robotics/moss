import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import {
  informationalCommand,
  verificationSteps,
} from '@rdk-moss/foundation/utils/verification-commands.js';
import { detectShellWriteTargets } from '@rdk-moss/foundation/safety/shell-write-detect.js';
import type { ToolResult } from '../tools/tool-types.js';
import { isFileMutationTool } from '../tools/tool-classes.js';

export type VerificationCheck =
  | 'format'
  | 'lint'
  | 'typecheck'
  | 'test'
  | 'check'
  | 'build'
  | 'script';

const SHELL_TOOLS = new Set(['exec', 'device_exec', 'shell']);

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

export function successfulReceipt(
  receipt: VerificationCall['receipt'],
  verification = receipt?.verification
) {
  return (
    !receipt ||
    (receipt.status === 'succeeded' &&
      receipt.dispatched &&
      !receipt.errorCode &&
      !receipt.checkPlanRejected &&
      !receipt.denial &&
      !receipt.mutationOutcome &&
      (!receipt.verification || receipt.verification === 'passed') &&
      (receipt.exitCode === 0 ||
        (receipt.exitCode === undefined &&
          !SHELL_TOOLS.has(receipt.toolName) &&
          (receipt.toolName !== 'run_tests' || (!verification && !receipt.verification)))))
  );
}

export type ToolObservation = Partial<
  Pick<ToolResult, 'receipt' | 'verification' | 'execution' | 'denial' | 'isError'>
> & {
  error?: unknown;
  is_error?: boolean;
  aborted?: unknown;
  outcome?: unknown;
  _synthetic?: unknown;
};

/** Legacy results may lack receipts. A replay is never a fresh success. */
export function hasSuccessfulToolOutcome(result: ToolObservation): boolean {
  const { receipt, execution, verification, outcome } = result;
  if (
    result.isError ||
    result.error ||
    result.is_error ||
    result._synthetic ||
    result.aborted ||
    result.denial ||
    (outcome !== undefined && outcome !== 'ok') ||
    (verification && verification !== 'passed')
  )
    return false;
  if (execution && (execution === 'hook-blocked' || execution.timedOut || execution.exitCode !== 0))
    return false;
  return successfulReceipt(receipt, verification);
}

export interface RecordedCall extends VerificationCall {
  resultText: string;
}

/** Legacy runs have no revision at all. Once stamped, unbound results cannot
 * be promoted to the current decision just because their run id matches. */
export function verificationScope(
  rows: Iterable<Pick<VerificationCall, 'receipt'> | undefined>,
  required?: number
) {
  let latest: number | undefined;
  for (const row of rows) {
    const revision = row?.receipt?.taskRevision;
    if (revision !== undefined && (latest === undefined || revision > latest)) latest = revision;
  }
  const revision = required ?? latest ?? 0;
  return {
    revision,
    matches: (receipt: VerificationCall['receipt']) =>
      (latest === undefined && revision === 0) || receipt?.taskRevision === revision,
  };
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
  // Only the active tail is relevant. Finish a whole batch even when the
  // boundary falls inside it, so a duplicate ID cannot become unambiguous.
  const limit = totalToolCalls && totalToolCalls >= 1 ? totalToolCalls : Infinity;
  for (let index = messages.length - 1; index >= 0 && calls.length < limit; index--) {
    const { role, content } = messages[index]!;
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
    for (let i = content.length - 1; i >= 0; i--) {
      const block = content[i]!;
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
          (result.outcome !== undefined && result.outcome !== 'ok') ||
          !!result.aborted ||
          !!result._synthetic,
        ...(result?.outcome ? { outcome: result.outcome } : {}),
        ...(result?.verification ? { verification: result.verification } : {}),
        ...(result?.receipt ? { receipt: result.receipt } : {}),
      });
    }
  }
  calls.reverse();
  return totalToolCalls === undefined || calls.length <= totalToolCalls
    ? calls
    : calls.slice(-totalToolCalls);
}

export function isMutation({ name, input, receipt }: VerificationCall): boolean {
  if (receipt?.changes?.length) return true;
  if (isFileMutationTool(name) || name === 'device_file_write' || name === 'delete_file')
    return true;
  return SHELL_TOOLS.has(name) && typeof input.command === 'string' && writes(input.command);
}

function writes(command: string): boolean {
  return (
    detectShellWriteTargets(command, process.cwd()).targets.length > 0 ||
    /^(?:git\s+(?:apply|am|checkout|restore|mv|rm)|prettier\b.*--write|eslint\b.*--fix|npm\s+run\s+(?:format|lint:fix)\b(?!:check))/.test(
      command.trim()
    )
  );
}

// Only the program or the interpreter's script operand can declare a check.
// Never search arbitrary arguments, command strings (-c/-e) or printed text.
function projectScript(words: string[]) {
  const [program, ...args] = words;
  if (!program || words.some((word) => /[$\x60\r\n]/.test(word))) return false;
  const tool = program.split('/').at(-1)!;
  const named = (file: string) =>
    /^(?:verify|validate|check|audit|self[-_]?check)[a-z0-9_. -]*\.(?:py|sh|mjs|cjs|js)$/i.test(
      file
    );
  if (!/^(?:python3?|node|sh|bash)$/.test(tool)) return program.includes('/') && named(tool);
  for (const word of args) {
    if (!word.startsWith('-')) return named(word.split('/').at(-1)!);
    if (tool.startsWith('python') && /^-[BIuOEsS]+$/.test(word)) continue;
    if ((tool === 'sh' || tool === 'bash') && /^-[eux]+$/.test(word)) continue;
    if (tool === 'node' && ['--no-warnings', '--enable-source-maps'].includes(word)) continue;
    return false;
  }
  return false;
}

function verificationPlan(command: string) {
  const { parts: steps, masked } = verificationSteps(command);
  const parts = steps.map((step) => {
    const informational = informationalCommand(step);
    const project = !informational && projectScript(step.words);
    const kinds = informational ? [] : checkKinds(step.text, project, Boolean(step.reporter));
    return { ...step, informational, project, kinds };
  });
  const selfCheck = parts.some((part) => part.project);
  // A merged stream cannot assign one runner's report to another invocation.
  const tests = parts.filter((part) => part.kinds.includes('test'));
  const sharedReport = tests.length > 1 && tests.some((part) => part.reporter);
  const single =
    parts.length === 1 ||
    (parts.length === 2 && parts[0]!.words[0] === 'cd' && parts[0]!.words.length === 2);
  return { parts, selfCheck, sharedReport, masked: masked || (!single && selfCheck) };
}

function checkKinds(cmd: string, project: boolean, needsReport: boolean): VerificationCheck[] {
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
    needsReport ||
    /^python(?:3(?:\.\d+)?)?(?:\s+-[BEIus]+)*\s+(?!-)[^\s$|;&`]+\.py\s+(?:--)?self-?test(?:\s|$)/.test(
      cmd
    ) ||
    /^node\s+\S*(?:test|\.spec)\S*\.[cm]?js(?:\s|$)/.test(cmd) ||
    /^python(?:3(?:\.\d+)?)?(?:\s+-[BEIus]+)*\s+(?!-)(?:[^\s$|;&\x60]*\/)?(?:(?:check|verify|test)(?:_[\w-]+)?|[\w-]+_test)\.py(?:\s|$)/.test(
      cmd
    )
  )
    return ['test'];
  return project ? ['check'] : [];
}

/** Classification only. Never reconstruct a command from the decoded words. */
export function analyzeVerificationCommand(command: string) {
  const { parts, masked, selfCheck, sharedReport } = verificationPlan(command);
  const checks = [...new Set(parts.flatMap((part) => part.kinds))];
  const discovery = parts.some((part) => part.informational && part.reporter);
  const optional = parts.some((part) => part.optional && !part.reporter);
  return {
    steps: masked ? [] : parts.map((part) => part.words),
    checks: masked ? [] : checks,
    ...(discovery && !checks.length && { discovery: true as const }),
    ...(optional && { optional: true as const }),
    ...(!masked && selfCheck && { selfCheck: true as const }),
    ...(!masked && sharedReport && { sharedReport: true as const }),
    ...(masked && checks.length && { maskedChecks: checks }),
  };
}

export function checksForCommand(command: string): VerificationCheck[] {
  return analyzeVerificationCommand(command).checks;
}

function normalizedWords(words: string[]) {
  // -B only suppresses bytecode writes. Keep the interpreter, test selection
  // and all flags that change imports or execution in the retry identity.
  if (
    /^python(?:3(?:\.\d+)?)?$/.test(words[0] ?? '') &&
    words[1] === '-B' &&
    words[2] === '-m' &&
    words[3]
  )
    return [words[0]!, ...words.slice(2)];
  const index = words[0] === 'node' && words[1] === '--test' ? 2 : 1;
  if ((words[0] === 'node' || words[0] === 'cd') && words.length === index + 1)
    return [...words.slice(0, index), words[index]!.replace(/^\.\/(?=[^/-])/, '')];
  return words;
}

export function rejectedCheckPlan(call: VerificationCall, masked?: boolean) {
  const r = call.receipt;
  return (
    r?.checkPlanRejected === true &&
    call.name === 'run_tests' &&
    r.toolName === call.name &&
    call.id === r.toolCallId &&
    !!r.target &&
    r.dispatched &&
    r.status === 'failed' &&
    call.isError &&
    call.outcome === 'error' &&
    r.verification === 'blocked' &&
    call.verification === 'blocked' &&
    !r.denial &&
    !r.mutationOutcome &&
    !r.backgroundId &&
    r.exitCode === undefined &&
    !r.changes?.length &&
    typeof call.input.command === 'string' &&
    !call.input.file &&
    call.input.suite !== true &&
    (masked ?? verificationPlan(call.input.command).masked)
  );
}

type PendingCheck = {
  ordinal: number;
  kinds: VerificationCheck[];
  turn?: number;
  processOnly?: true;
};
type CheckGap = PendingCheck & { reason: 'masked_exit' | 'missing_report' };

function laterThan(prior: PendingCheck, turn?: number) {
  return prior.turn === undefined || (turn !== undefined && turn > prior.turn);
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
      r.taskRevision !== edit.taskRevision ||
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

  /** Keep the status and its source index together, including a still-open failure. */
  readonly checks = new Map<VerificationCheck, { passed: boolean; ordinal: number }>();
  maskedExit = false;
  /** A missing exit or report calls for a direct retry without recording a failure. */
  readonly gaps = new Map<string, CheckGap>();
  private readonly openFailures = new Map<string, PendingCheck>();
  readonly rejectedPlans = new Map<string, number>();

  get missingChecks() {
    return new Set([...this.gaps.values()].flatMap(({ kinds }) => kinds));
  }

  private expire(kinds: Iterable<VerificationCheck>) {
    for (const kind of kinds) if (this.checks.get(kind)?.passed) this.checks.delete(kind);
  }

  private record(check: PendingCheck, passed: boolean, key?: string, standalone = true) {
    if (passed && key) {
      // Completion order within one parallel batch cannot prove a retry.
      for (const pending of standalone ? [this.openFailures, this.gaps] : [this.openFailures]) {
        const prior = pending.get(key);
        if (prior && laterThan(prior, check.turn)) pending.delete(key);
      }
    } else if (key) this.openFailures.set(key, check);
    const missing = passed && this.gaps.size ? this.missingChecks : undefined;
    for (const kind of check.kinds) {
      if (!missing?.has(kind)) this.checks.set(kind, { passed, ordinal: check.ordinal });
    }
  }

  get pendingCalls(): number[] {
    return [...new Set([...this.openFailures.values()].map(({ ordinal }) => ordinal))];
  }

  /** A green check on B cannot supply the evidence for a still-failing A. */
  get results() {
    const results = new Map(this.checks);
    for (const { ordinal, kinds } of this.openFailures.values())
      for (const kind of kinds) results.set(kind, { ordinal, passed: false });
    return results;
  }

  get failed(): boolean {
    return this.openFailures.size > 0 || [...this.checks.values()].some((check) => !check.passed);
  }

  observe(call: VerificationCall, ordinal = 0, changed = isMutation(call)): boolean {
    const { name, input, outcome, receipt } = call;
    const verification = call.verification ?? receipt?.verification;
    if (!executed(outcome)) return false;
    if (
      receipt &&
      (!receipt.dispatched ||
        receipt.backgroundId ||
        (receipt.status !== 'succeeded' && receipt.status !== 'failed'))
    )
      return false;
    const { turn, taskId, taskRevision, target } = receipt ?? {};
    const passed = hasSuccessfulToolOutcome(call);
    if (changed) {
      this.rememberEdit(call, passed);
      this.maskedExit = false;
      // Even a failed shell chain may already have modified the workspace.
      this.expire(this.checks.keys());
    }
    if (name === 'diagnostics') {
      if (!receipt) return false;
      let checked = false;
      for (const { kind, status, exitCode } of receipt.diagnosticChecks ?? []) {
        if (status === 'unknown') continue;
        const ok = status === 'passed' && exitCode === 0;
        if (
          ok &&
          (!passed ||
            receipt.verification !== 'passed' ||
            receipt.exitCode !== 0 ||
            (Array.isArray(input.paths) && input.paths.length))
        )
          continue;
        const key = JSON.stringify([name, taskId, taskRevision, target, kind]);
        this.record({ ordinal, turn, kinds: [kind] }, ok, key);
        checked = true;
      }
      return checked && passed;
    }
    const runner = name === 'run_tests';
    if (!runner && !SHELL_TOOLS.has(name)) return false;
    if (input.run_in_background === true || input.background === true) return false;
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const {
      parts,
      masked: obscured,
      sharedReport,
    } = verificationPlan(runner && input.file ? '' : command);
    const unstarted = rejectedCheckPlan(call, obscured);
    // A masked exit cannot clear a failure.
    if (obscured) {
      this.maskedExit = true;
      if (runner && !passed && !unstarted) {
        // A rejected command never ran. Require its check category on retry,
        // without recording a failed test for e.g. a piped typecheck.
        const kinds = verification === 'blocked' ? parts.flatMap((part) => part.kinds) : [];
        if (!kinds.length) kinds.push('test');
        this.record({ ordinal, turn, kinds }, false);
        return false;
      }
    }
    let lastWrite = changed && !obscured ? parts.length - 1 : -1;
    while (lastWrite >= 0 && !writes(parts[lastWrite]!.text)) lastWrite--;
    if (changed && !obscured && lastWrite < 0) return false;
    const scope: (string[] | string[][])[] = [];
    const keyFor = (commandTarget: unknown) =>
      JSON.stringify([
        receipt?.sessionKey,
        receipt?.runId,
        taskId,
        taskRevision,
        name === 'device_exec',
        target,
        input.cwd,
        scope,
        commandTarget,
      ]);
    const checks: { key: string; kinds: VerificationCheck[] }[] = [];
    let inspected = false;
    let commands = 0;
    for (const [index, part] of parts.entries()) {
      const { text, words, identity, kinds, project } = part;
      if (!text || /^(?:cd|pushd|popd|export|unset|source|set)(?:\s|$)/.test(text)) {
        // A direct retry starts in the same local workspace. Only elide a
        // literal leading cd, never a device path, expansion or nested scope.
        if (
          index === 0 &&
          (parts.length === 2 || obscured) &&
          name !== 'device_exec' &&
          input.cwd === undefined &&
          words.length === 2 &&
          words[0] === 'cd' &&
          words[1] === this.workspaceDir &&
          /^\/[\p{L}\p{N}_./ -]*$/u.test(words[1])
        )
          continue;
        scope.push(identity ?? normalizedWords(words));
        continue;
      }
      commands++;
      if (index <= lastWrite || part.informational) continue;
      if (
        /^(?:cat|head|tail|less|ls|stat|diff|git\s+(?:diff|status|show)|moss\s+(?:verify|check|bench))\b/.test(
          text
        )
      ) {
        inspected = true;
        continue;
      }
      // A project script's outer zero alone does not measure its assertions.
      // Existing test runners keep their own exit and reporter semantics.
      if (!obscured && !runner && project && !verification && kinds.includes('check')) {
        const key = keyFor(identity ?? normalizedWords(words));
        const prior = this.openFailures.get(key);
        if (passed) {
          this.expire(kinds);
          if (receipt?.exitCode === 0 && prior?.processOnly && laterThan(prior, turn)) {
            this.openFailures.delete(key);
            if (this.checks.get('check')?.ordinal === prior.ordinal) this.checks.delete('check');
          }
          return false;
        }
        if (receipt?.exitCode != null && receipt.exitCode !== 0) {
          if (!prior || prior.processOnly)
            this.record({ ordinal, turn, kinds, processOnly: true }, false, key);
          return false;
        }
      }
      if (
        runner &&
        !obscured &&
        !kinds.length &&
        !/^(?:echo|printf|pwd|true|:)(?:\s|$)/.test(text) &&
        !writes(text)
      )
        kinds.push('test');
      if (!kinds.length && !obscured && parts.length === 1 && this.runsEditedScript(call, words))
        kinds.push('script');
      if (kinds.length) {
        const retry = part.optional ? words.filter((_, index) => index !== part.optional) : words;
        checks.push({ key: keyFor(identity ?? normalizedWords(retry)), kinds });
      }
    }
    // Keep rejected proposals separate from actual test failures. A named check
    // retains its identity. A plan with no identifiable target needs a direct test.
    if (unstarted) {
      if (turn !== undefined) {
        for (const { key } of checks.length ? checks : [{ key: keyFor('test') }])
          this.rejectedPlans.set(key, turn);
      }
      return false;
    }
    // A host test runner can use an arbitrary reporter, a single file, or a suite.
    if (runner && !checks.length) {
      const file = typeof input.file === 'string' ? input.file.trim().replace(/^\.\//, '') : '';
      const suite = file && !file.endsWith('.py') ? ['node', '--test', file] : { file, command };
      checks.push({ key: keyFor(suite), kinds: ['test'] });
    }
    const missingReport =
      verification === 'unknown' ||
      (passed && (sharedReport || parts.some((part) => part.optional && !part.reporter))) ||
      (receipt &&
        passed &&
        !verification &&
        parts.some((part) => !part.informational && part.reporter));
    if (obscured || missingReport) {
      for (const { key, kinds } of checks) {
        this.gaps.set(key, {
          kinds,
          ordinal,
          turn,
          reason: obscured ? 'masked_exit' : 'missing_report',
        });
        this.expire(kinds);
      }
      return false;
    }
    if (!checks.length) return passed && inspected;
    if (
      this.rejectedPlans.size &&
      passed &&
      commands === 1 &&
      outcome === 'ok' &&
      receipt?.verification === 'passed' &&
      receipt.exitCode === 0 &&
      turn !== undefined
    ) {
      for (const { key, kinds } of checks) {
        for (const ref of [key, ...kinds.map((kind) => keyFor(kind))])
          if ((this.rejectedPlans.get(ref) ?? Infinity) < turn) this.rejectedPlans.delete(ref);
      }
    }

    // A failed && chain requires proof of each check, never replay of a mutation.
    for (const { key, kinds } of checks)
      this.record(
        { ordinal, turn, kinds },
        passed,
        verification === 'blocked' ? undefined : key,
        commands <= 1
      );
    return passed;
  }
}
