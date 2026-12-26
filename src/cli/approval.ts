import * as readline from 'node:readline';
import type {
  ToolApprovalDecision,
  ToolApprovalRequest,
} from '@rdk-moss/core/agent/agent-hooks.js';
import {
  classifyApprovalDeviceCall,
  decideToolApproval,
  describeToolApproval,
  hasAutoApproval,
  inferRequestSideEffectClass,
  isWorkspaceFileMutation,
  isWorkspaceTrustEligible,
  workspaceFileMutationTools,
  workspaceTrustRoot,
  type ApprovalSafetyMode,
  type ToolApprovalPreview,
} from '@rdk-moss/core/agent/approval-policy.js';
import {
  deviceIdsMatchTrustList,
  grantDeviceOperation,
  isDeviceTrustEnv,
  parseDeviceTrustList,
} from '@rdk-moss/foundation/safety/device-trust.js';
import { assertSandboxPath } from '@rdk-moss/foundation/safety/sandbox-paths.js';
import { sanitizeSecrets } from '@rdk-moss/foundation/safety/secret-sanitizer.js';
import { findProtectedPathHits } from '@rdk-moss/foundation/safety/protected-paths.js';
import {
  mossConfigDirs,
  protectedGrantKey,
  protectedPathDeniedReason,
  protectedPathHeadlessNotice,
  protectedPathHeadlessReason,
  protectedPathStringPrompt,
  protectedPathView,
} from './protected-path-prompt.js';
import { noteProtectedPathApproved } from '@rdk-moss/foundation/safety/protected-path-approvals.js';
import { recordDevicePolicyDecision } from './device-policy-log.js';
import { deviceDestructivePrompt } from './device-safety-prompt.js';
import { formatHeadlessBlockNotice, formatHeadlessBlockReason, isZhLocale } from './cli-locale.js';
import { normalizeSafetyModeConfig } from './config-values.js';
import { loadConfigFile, saveConfigFile } from './config-file.js';
import { resolveConfigDir } from './config-env.js';
import type { ConfigApprovalPolicy } from './config-types.js';
import { deriveEngineQuantas, type CliInteractionMode } from './interaction-mode.js';
import {
  parsePermissionRuleSpec,
  type PermissionRule,
  type PermissionRuleRegistry,
  type ResolvedPermissionRules,
} from '@rdk-moss/core/agent/permission-rules.js';
import { buildApprovalDetailLines, type ApprovalDetailContext } from './approval-detail.js';
import { getCliInteractionMode } from './interaction-mode.js';
import { setUserQuestionAsker } from '@rdk-moss/core/tools/user-question-asker.js';
import type { CliDetailMode } from './output.js';
import { afterPermissionRequestHook } from './permission-request.js';
import { runNotificationHooks } from './hooks.js';

export {
  formatCliInteractionModeLabel,
  getCliInteractionMode,
  inferCliInteractionModeFromMessages,
  parseCliInteractionMode,
  setCliInteractionMode,
  subscribeCliInteractionMode,
  type CliInteractionMode,
} from './interaction-mode.js';

/** Canonical safety ceiling lives in the core approval policy. */
export type CliSafetyMode = ApprovalSafetyMode;

export { isAllowedDuringPlanMode } from '@rdk-moss/core/agent/approval-policy.js';
export { isReadonlyExecCommand } from '@rdk-moss/foundation/safety/readonly-command.js';

/**
 * Structured approval payload, so a UI does not have to re-parse the flattened
 * prompt string to recover what is being approved. The reference clients title
 * these dialogs by intent ("Create file", "Edit file", "Bash command") and ask
 * one question; this carries exactly that.
 */
export interface ApprovalDialog {
  /** Short imperative title, e.g. `Create file` / `Edit file` / `Bash command`. */
  title: string;
  /** The thing being acted on (path, command, device target). */
  subject?: string;
  /** Detail/diff lines, already sanitized and capped. */
  detail: string[];
  /** One-line scope, e.g. `workspace file change`. */
  scope?: string;
  /** The question the dialog asks. */
  question: string;
  /**
   * Option-2 label override (A6.52): `a`'s trust grant is class-dependent —
   * workspace file edits, session-trust-eligible tools, or nothing at all —
   * and the frozen generic label ("don't ask again this session") lied for
   * the classes where it grants nothing.
   */
  trustOptionLabel?: string;
  /** Whether option 2 can grant a real session-scoped trust. */
  trustOptionAvailable?: boolean;
  /** Option-3 label override (A6.53 network wording). */
  denyOptionLabel?: string;
}

import {
  buildCliApprovalView,
  getCliApprovalViewAsker,
  normalizeApprovalAnswer,
} from './approval-view.js';
import {
  hookAskDeniedReason,
  hookAskHeadlessReason,
  hookAskPromptLines,
  type ToolApprovalContext,
} from './hook-ask.js';

export type AskUser = (
  question: string,
  abortSignal?: AbortSignal,
  dialog?: ApprovalDialog
) => Promise<string>;

let interactiveAsker: AskUser | null = null;
/** Separate channel for ask_user_question so TUI can render option pickers
 *  instead of the y/a/n permission chooser (which swallows numbered answers). */
const interactiveUserQuestionAsker: AskUser | null = null;

export interface CliToolApprovalOptions {
  approvalPolicy?: ConfigApprovalPolicy;
  trustedTools?: readonly string[];
  deniedTools?: readonly string[];
  workspaceDir?: string;
  /**
   * `--add-dir` roots: the workspace-file-tool containment check accepts them
   * as well, so file writes there are approved like workspace writes. The
   * tools enforce the same roots; this is not a bypass.
   */
  additionalDirectories?: readonly string[];

  device?: { host: string; user?: string; port?: number } | null;

  boardMode?: () => boolean;

  /**
   * v0.26 (T01): safetyModeOverride/autoApprove removed — the /yolo fullPower
   * bypass is retired; the interaction mode is the single mode axis (mode=full
   * derives full-access + never via deriveEngineQuantas).
   */
  /** Instance-scoped interaction mode for embedded or concurrent agents. */
  interactionMode?: () => CliInteractionMode;

  /**
   * Device safety policy: `full` opts this process into destructive device
   * operations (the `--trust-device` flag and `permissions.deviceTrust`).
   * Absent stays gated. Env `MOSS_DEVICE_TRUST` is also consulted directly.
   */
  deviceTrust?: 'gated' | 'full';
  /** Hosts / device ids that may run the destructive tier without a prompt. */
  trustedDevices?: readonly string[];

  /**
   * v0.26 (T03): live rule-table getter — user + workspace + SESSION rules
   * merged. Called per tool call so /permissions add and 'a' take effect on
   * the very next call (PRD W2 运行中生效). Absent → an empty rule table;
   * embedded hosts that only set trustedTools/deniedTools get those
   * translated into rules internally.
   */
  permissionRules?: () => ResolvedPermissionRules;
  /** Shared session registry for grants created by the interactive approval UI. */
  sessionPermissionRules?: PermissionRuleRegistry;

  /**
   * v0.26 (T03): startup read-only ceiling (--read-only / env / migrated
   * cautious profile). Compresses ANY mode including full.
   */
  readOnlyCeiling?: boolean;

  detailMode?: CliDetailMode;

  /**
   * Answering "a" (don't ask again) also appends the tool to the user
   * config's trustedTools so the grant survives restarts. Wired only for
   * interactive sessions — scripted/test answers never touch a config file.
   * Safety checks still apply to trusted tools.
   */
  persistTrust?: boolean;

  /**
   * O94: CLI was started with `-p` / `--print`. Protected-path writes must
   * deny immediately without prompting — even when stdin is a TTY (interactive
   * terminals still set isTTY under `moss -p`). Prefer this flag over reading
   * argv; argv is a fallback when the flag was not wired.
   */
  printMode?: boolean;
}

/** A CLI policy hook whose interactive asker can be scoped by an embedding host. @beta */
export type CliToolApprovalHook = ((
  request: ToolApprovalRequest,
  context?: ToolApprovalContext
) => Promise<ToolApprovalDecision>) & {
  setAsker(asker: AskUser | null): () => void;
  setInteractionModeResolver(resolve: (() => CliInteractionMode) | null): () => void;
};

/** Structured approval payload the prompts and host UIs render. */
export type CliToolApprovalPreview = ToolApprovalPreview;

export function setCliApprovalAsker(asker: AskUser | null): void {
  interactiveAsker = asker;
  syncUserQuestionAskerPort();
}

/** Mirror the effective asker into the core port so tools resolve it without
 *  importing the CLI layer (dynamic fallback preserved at every mutation). */
function syncUserQuestionAskerPort(): void {
  setUserQuestionAsker(interactiveUserQuestionAsker ?? interactiveAsker ?? undefined);
}

export function resolveCliSafetyMode(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): CliSafetyMode {
  if (argv.includes('--read-only')) return 'read-only';
  if (argv.includes('--workspace-write')) return 'workspace-write';
  if (argv.includes('--full-access')) return 'full-access';
  const raw = (env.MOSS_SAFETY_MODE || env.MOSS_CLI_SAFETY_MODE || '').toLowerCase().trim();
  const envMode = normalizeSafetyModeConfig(raw);
  if (envMode) return envMode;
  // v0.26 default flip (PRD W1): the out-of-box mode is `full` — the
  // no-signal fallback here matches it so the two resolution paths agree.
  return 'full-access';
}

/**
 * True when CLI argv includes `-p` / `--print` (stops at `--`).
 * Used so protected-path deny does not depend only on `stdin.isTTY`.
 */
export function argvRequestsPrintMode(argv: readonly string[] = process.argv.slice(2)): boolean {
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg === '-p' || arg === '--print') return true;
  }
  return false;
}

/** O94: `-p`/`--print` option or argv — deny protected writes without prompting. */
function isApprovalPrintMode(options: CliToolApprovalOptions): boolean {
  return options.printMode === true || argvRequestsPrintMode();
}

function workspaceMutationPaths(toolName: string, input: Record<string, unknown>): string[] {
  if (toolName === 'move_file') {
    return [input.source, input.destination].filter(
      (value): value is string => typeof value === 'string'
    );
  }
  if (toolName === 'apply_patch' && typeof input.patch === 'string') {
    return Array.from(input.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm))
      .map((match) => match[1]?.trim())
      .filter((value): value is string => Boolean(value));
  }
  return typeof input.path === 'string' ? [input.path] : [];
}

async function workspaceMutationBlockReason(
  toolName: string,
  workspaceFileMutation: boolean,
  input: Record<string, unknown>,
  workspaceDir: string | undefined,
  additionalDirectories?: readonly string[]
): Promise<string | undefined> {
  if (!workspaceFileMutation) return undefined;
  const root = workspaceDir || process.cwd();
  const extraRoots =
    additionalDirectories && additionalDirectories.length > 0
      ? [...additionalDirectories]
      : undefined;
  for (const filePath of workspaceMutationPaths(toolName, input)) {
    try {
      await assertSandboxPath({ filePath, cwd: root, root, ...(extraRoots ? { extraRoots } : {}) });
    } catch (err) {
      return `Workspace file tool blocked path outside the sandbox: ${sanitizeSecrets(String(filePath))}. ${sanitizeSecrets(err instanceof Error ? err.message : String(err))}`;
    }
  }
  return undefined;
}

function stripPromptControlChars(value: string): string {
  return Array.from(value)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .join('');
}

function cleanPromptText(value: string): string {
  return stripPromptControlChars(sanitizeSecrets(value)).replace(/\s+/g, ' ').trim();
}

/**
 * Compact a value to fit in approval prompts.
 * Handles multiline input by preserving the first line and marking as (multiline) if needed.
 * Limit is in characters; default 220.
 */
function compactPromptValue(value: unknown, limit = 220): string | undefined {
  if (typeof value !== 'string') return undefined;

  // Check for multiline input before cleaning
  const hasMultiline = /\n/.test(value);
  const stripped = stripPromptControlChars(sanitizeSecrets(value));

  if (hasMultiline) {
    const firstLine = stripped.split('\n')[0];
    const cleaned = cleanPromptText(firstLine).trim();
    if (!cleaned) return undefined;
    const suffix = ' (multiline)';
    const availableLimit = limit - suffix.length;
    return cleaned.length > availableLimit
      ? `${cleaned.slice(0, availableLimit - 1)}…${suffix}`
      : `${cleaned}${suffix}`;
  }

  const cleaned = cleanPromptText(stripped);
  if (!cleaned) return undefined;
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

function compactInputValue(
  input: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = compactPromptValue(input[key]);
    if (value) return value;
  }
  return undefined;
}

/**
 * Extract file paths from patch if in standard format.
 * Format: *** Update|Add|Delete File: <path>
 * Fallback: if format unrecognized or too many files, show summary instead.
 */
function patchPathSummary(input: Record<string, unknown>): string | undefined {
  const patch = typeof input.patch === 'string' ? input.patch : undefined;
  if (!patch) return undefined;

  // Try standard format first
  const paths = Array.from(patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm))
    .map((match) => cleanPromptText(match[1] ?? ''))
    .filter(Boolean);

  if (paths.length > 0) {
    if (paths.length === 1) return paths[0];
    return `${paths.slice(0, 3).join(', ')}${paths.length > 3 ? `, +${paths.length - 3} more` : ''}`;
  }

  // Fallback: if no paths extracted, show patch size summary
  const lineCount = patch.split('\n').length;
  return `patch (${lineCount} lines)`;
}

function approvalTargetSummary(
  toolName: string,
  input: Record<string, unknown>
): string | undefined {
  const command = compactInputValue(input, ['command', 'cmd', 'shell_command']);
  if (command) return command;
  const source = compactInputValue(input, ['source', 'src']);
  const destination = compactInputValue(input, ['destination', 'dest', 'target']);
  if (source && destination) return `${source} -> ${destination}`;
  const patch = patchPathSummary(input);
  if (patch) return patch;
  if (toolName === 'multi_edit' && Array.isArray(input.edits)) {
    const paths: string[] = [];
    for (const item of input.edits) {
      if (!item || typeof item !== 'object') continue;
      const filePath = (item as Record<string, unknown>).path;
      if (typeof filePath === 'string' && filePath.trim()) paths.push(cleanPromptText(filePath));
    }
    if (paths.length > 0) {
      const shown = paths.slice(0, 3);
      const extra = paths.length - shown.length;
      return extra > 0 ? `${shown.join(', ')}, +${extra} more` : shown.join(', ');
    }
  }
  const directTarget = compactInputValue(input, [
    'path',
    'file_path',
    'filepath',
    'file',
    'url',
    'uri',
    'href',
    'task',
    'description',
    'query',
    'id',
  ]);
  if (directTarget) return directTarget;
  return cleanPromptText(toolName);
}

function approvalActionSummary(
  preview: CliToolApprovalPreview,
  input: Record<string, unknown>
): string {
  const toolName = preview.toolName;
  const hasCommand = compactInputValue(input, ['command', 'cmd', 'shell_command']) !== undefined;
  if (hasCommand && preview.sideEffect === 'device_mutation') return 'run a command on the device';
  if (hasCommand && /background/i.test(toolName)) return 'start a background command';
  if (hasCommand) return 'run a local command';
  if (preview.sideEffect === 'memory_write') return 'update memory';
  if (preview.sideEffect === 'runtime_state') return 'change session state';
  if (preview.sideEffect === 'subagent') return 'start a sub-agent task';
  if (preview.sideEffect === 'credential') return 'use credentials';
  if (preview.sideEffect === 'external_message') return 'send an external message';
  if (preview.sideEffect === 'device_mutation') return 'change the connected device';
  if (/apply_patch|patch/i.test(toolName)) return 'apply a patch';
  if (/write|create/i.test(toolName)) return 'write a file';
  if (/edit|replace|update/i.test(toolName)) return 'edit a file';
  if (/delete|remove/i.test(toolName)) return 'delete something';
  return `use ${cleanPromptText(toolName)}`;
}

function approvalScopeSummary(
  preview: CliToolApprovalPreview,
  input: Record<string, unknown>
): string {
  const hasCommand = compactInputValue(input, ['command', 'cmd', 'shell_command']) !== undefined;
  switch (preview.sideEffect) {
    case 'local_write':
      return hasCommand ? 'workspace command' : 'workspace file change';
    case 'device_mutation':
      return 'connected device';
    case 'memory_write':
      return 'Moss memory';
    case 'runtime_state':
      return 'current session';
    case 'subagent':
      return 'sub-agent';
    case 'credential':
      return 'credentials';
    case 'external_message':
      return 'external message';
    case 'readonly':
      return 'read-only';
  }
}

function approvalAlwaysSummary(preview: CliToolApprovalPreview): string | undefined {
  if (preview.sideEffect === 'device_mutation') return undefined;
  if (isWorkspaceTrustEligible(preview)) return 'trusts workspace file-tool edits';
  return `allows ${preview.toolName}`;
}

export interface TaskApprovalContext {
  taskId: string;
  goal: string;
  phase: string;
  attempt?: number;
  targetDeviceId?: string;
}

/**
 * Task OS §11 — approval as task experience. Renders the why/impact block:
 * what operation, which task it serves, why now, what it affects, and what
 * happens if declined. Absent task context or explicit reason → no block
 * (legacy prompt unchanged).
 */
export function buildTaskApprovalBlock(
  preview: CliToolApprovalPreview,
  input: Record<string, unknown>,
  task?: TaskApprovalContext
): string[] {
  const reason =
    typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim()
      : task
        ? task.phase === 'verifying' || task.phase === 'reverifying'
          ? 'verification cannot proceed without this step'
          : 'required by the current task plan step'
        : undefined;
  if (!task && reason === undefined) return [];

  const command =
    typeof input.command === 'string' || typeof input.cmd === 'string'
      ? String(input.command ?? input.cmd)
      : '';
  const remotePath = typeof input.remote_path === 'string' ? input.remote_path : undefined;

  let impact: string;
  if (preview.sideEffect === 'device_mutation') {
    if (/\b(restart|stop|kill|reboot|poweroff|systemctl)\b/i.test(command)) {
      impact = 'the affected device service will be interrupted (typically seconds)';
    } else if (remotePath) {
      impact = `the file at ${remotePath} on the device will be overwritten`;
    } else {
      impact = 'device state changes (command runs on the live device)';
    }
  } else if (preview.sideEffect === 'local_write') {
    impact = 'workspace files change';
  } else {
    impact = approvalScopeSummary(preview, input);
  }

  const lines = ['', 'Task context:'];
  lines.push(
    `  operation: ${approvalActionSummary(preview, input)}${command ? ` — ${command.slice(0, 120)}` : ''}`
  );
  if (task) {
    lines.push(
      `  task: ${task.goal.slice(0, 80)} (${task.phase}${task.attempt ? `, attempt ${task.attempt}` : ''})`
    );
  }
  if (task?.targetDeviceId) {
    lines.push(`  target device: ${task.targetDeviceId}`);
  }
  if (reason) lines.push(`  reason: ${reason}`);
  lines.push(`  impact: ${impact}`);
  if (task) {
    lines.push('  if declined: the task stays blocked (needs user) until approved or skipped');
  }
  return lines;
}

export function renderCliApprovalPrompt(
  preview: CliToolApprovalPreview,
  input: Record<string, unknown>,
  detailCtx: ApprovalDetailContext = {},
  task?: TaskApprovalContext,
  options: { persistTrust?: boolean; allowTrust?: boolean } = {}
): string {
  const target = approvalTargetSummary(preview.toolName, input);
  const detail = buildApprovalDetailLines(preview.toolName, preview.sideEffect, input, detailCtx);
  const always = options.allowTrust === false ? undefined : approvalAlwaysSummary(preview);
  const taskBlock = buildTaskApprovalBlock(preview, input, task);

  const lines = [
    '',
    `Background: ${preview.decisionContext}`,
    '',
    `Moss wants to ${approvalActionSummary(preview, input)}`,
    target ? `  ${target}` : '(no target information available)',
  ];

  if (detail.length > 0) {
    lines.push('Details:');
    lines.push(...detail);
  }

  if (taskBlock.length > 0) {
    lines.push(...taskBlock);
  }

  lines.push('');
  lines.push(`Scope: ${approvalScopeSummary(preview, input)}`);
  if (always) {
    const duration = options.persistTrust
      ? 'this session and attempt to save to the user config'
      : 'this Moss session only';
    lines.push(`([a]lways ${always} — ${duration})`);
    lines.push('Allow once, [a]lways, or [N]o? ');
  } else {
    lines.push(
      preview.sideEffect === 'device_mutation'
        ? 'Allow once or deny (device mutations always re-prompt). [y/N] '
        : 'Allow once or deny. [y/N] '
    );
  }

  return lines.join('\n');
}

/**
 * Dialog title in the reference clients' vocabulary. moss's extra surfaces
 * (device mutations) get their own honest titles rather than being folded into
 * the file/shell ones.
 */
export function approvalDialogTitle(toolName: string): string {
  switch (toolName) {
    case 'write_file':
      return 'Create file';
    case 'edit_file':
    case 'apply_patch':
    case 'multi_edit':
      return 'Edit file';
    case 'web_fetch':
      return 'Fetch';
    case 'bash':
    case 'shell':
    case 'exec':
    case 'run_command':
      return 'Bash command';
    case 'device_file_write':
      return 'Write file on device';
    case 'device_exec':
      return 'Run command on device';
    default:
      return toolName.replace(/_(file|command)$/, '').replace(/_/g, ' ') || 'Approve';
  }
}

function approvalDialogQuestion(title: string, subject: string | undefined): string {
  if (!subject) return 'Do you want to proceed?';
  if (title === 'Create file') return `Do you want to create ${subject}?`;
  if (title === 'Edit file') return `Do you want to make this edit to ${subject}?`;
  if (title === 'Bash command') return 'Do you want to proceed?';
  if (title === 'Write file on device') return `Do you want to write ${subject} on the device?`;
  if (title === 'Run command on device') return `Do you want to run this on the device?`;
  return 'Do you want to proceed?';
}

/** Build the structured dialog for a pending approval. */
export function describeApprovalDialog(
  preview: CliToolApprovalPreview,
  input: Record<string, unknown>,
  detailCtx: ApprovalDetailContext = {}
): ApprovalDialog {
  const title = approvalDialogTitle(preview.toolName);
  const subject = approvalTargetSummary(preview.toolName, input) || undefined;
  // Device mutations do not get a blanket grant from an ordinary approval.
  // Destructive or sensitive calls may instead offer their explicit scope.
  const grantScope = ' this session';
  const trustOptionLabel = isWorkspaceTrustEligible(preview)
    ? `Yes, and don\u2019t ask again for file edits${grantScope}`
    : `Yes, and always allow ${preview.toolName}${grantScope}`;
  return {
    title,
    ...(subject ? { subject } : {}),
    detail: buildApprovalDetailLines(preview.toolName, preview.sideEffect, input, detailCtx),
    scope: approvalScopeSummary(preview, input),
    question: approvalDialogQuestion(title, subject),
    ...(trustOptionLabel ? { trustOptionLabel } : {}),
    trustOptionAvailable: preview.sideEffect !== 'device_mutation',
    ...(preview.toolName === 'web_fetch'
      ? { denyOptionLabel: 'No, and tell moss what to do differently (esc)' }
      : {}),
  };
}

/** Pure decision preview; the policy module owns the table. */
export function describeCliToolApproval(
  request: ToolApprovalRequest,
  mode: CliSafetyMode,
  env: NodeJS.ProcessEnv = process.env,
  options: CliToolApprovalOptions = {}
): CliToolApprovalPreview {
  return describeToolApproval(request, mode, env, {
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
    ...(options.trustedTools ? { trustedTools: options.trustedTools } : {}),
    ...(options.deniedTools ? { deniedTools: options.deniedTools } : {}),
    boardMode: options.boardMode?.() === true,
  });
}

async function defaultAskUser(question: string, abortSignal?: AbortSignal): Promise<string> {
  if (!process.stdin.isTTY) return '';
  // Attention needed: fire the Notification lifecycle hook (terminal bell,
  // desktop notify, etc.) before blocking on the prompt.
  void runNotificationHooks({ reason: 'approval_required', message: question.slice(0, 200) });
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const finish = (answer: string) => {
      abortSignal?.removeEventListener('abort', onAbort);
      rl.close();
      resolve(answer);
    };
    const onAbort = () => finish('');
    if (abortSignal?.aborted) return finish('');
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    rl.once('SIGINT', () => finish(''));
    rl.question(question, finish);
  });
}

/**
 * "Don't ask again" that survives restarts (v0.26 T03): append the granted
 * tools to the user config's `permissions.allow` rule list (the trustedTools
 * write side moved to the permissions block, PRD W2). File edits persist the
 * whole edit family in one press (the session grant is workspace-wide, not
 * per tool); everything else persists the exact tool. Gated by persistTrust,
 * so scripted and test answers never touch a real config file. Allowed tools
 * still run through every safety check — an allow rule only removes the
 * prompt; deny rules and hard blocks still win.
 */
function persistAllowRule(preview: CliToolApprovalPreview, toolName: string): void {
  try {
    const granted = isWorkspaceTrustEligible(preview)
      ? [...workspaceFileMutationTools()]
      : [toolName];
    const current = loadConfigFile();
    const permissions = current.permissions ?? {};
    const allow = [...new Set([...(permissions.allow ?? []), ...granted])];
    const changed = allow.length !== (permissions.allow ?? []).length;
    if (!changed) return;
    saveConfigFile({ ...current, permissions: { ...permissions, allow } });
  } catch {
    /* a failed save only costs re-asking next session */
  }
}

function deviceTrustKeys(
  device: { host: string } | null | undefined,
  env: NodeJS.ProcessEnv
): string[] {
  return [
    ...new Set(
      [device?.host, env.MOSS_DEVICE_HOST, env.MOSS_DEVICE_ID]
        .map((value) => (value ?? '').trim())
        .filter((value) => value.length > 0)
    ),
  ];
}

export function createCliToolApprovalHook(
  mode: CliSafetyMode,
  env: NodeJS.ProcessEnv = process.env,
  options: CliToolApprovalOptions = {}
): CliToolApprovalHook {
  // Ordinary non-device 'a' grants apply to a tool or the file-edit family.
  // Sensitive and destructive device grants use the narrower scope below.
  const sessionAllowRules = new Set<string>();
  const sessionTrustedWorkspaces = new Set<string>();
  /** O94: "always for this path" grants — session only, never persisted. */
  const sessionProtectedGrants = new Set<string>();
  /** `${deviceKey}\0${scopeId}` — `a` trusts one command scope, not the whole tier. */
  const sessionTrustedScopes = new Set<string>();
  const workspaceRoot = workspaceTrustRoot(options.workspaceDir);
  let instanceAsker: AskUser | null = null;
  let instanceInteractionMode: (() => CliInteractionMode) | null = null;

  let headlessNoticeShown = false;

  const hook = async (
    request: ToolApprovalRequest,
    context?: ToolApprovalContext,
    observed = false
  ): Promise<ToolApprovalDecision> => {
    const { tool } = request;
    // O157: PreToolUse hooks that exited 0 with `ask`. Deny rules and hard
    // blocks still win; otherwise the user must confirm this call (prompt in
    // every mode, full included), and -p / no terminal refuses.
    const hookAsks =
      context?.hookAsks && context.hookAsks.length > 0 ? context.hookAsks : undefined;

    // ── live assembly (the hook ONLY assembles; the ordered decision lives in
    // core/agent/approval-policy, design §7-4) ──
    const liveInteraction = instanceInteractionMode?.() ?? options.interactionMode?.();
    const interaction: CliInteractionMode = liveInteraction ?? getCliInteractionMode();
    // Hosts with a live mode resolver already fold startup flags and config
    // into that mode. Do not let their original full-access defaults override
    // a later switch to manual or plan. Legacy hosts without a resolver keep
    // the constructor and environment auto-approval semantics.
    const effectiveMode: CliInteractionMode =
      liveInteraction !== undefined
        ? interaction
        : interaction === 'full' ||
            hasAutoApproval(options.approvalPolicy, env) ||
            mode === 'full-access'
          ? 'full'
          : interaction;
    const quantas = deriveEngineQuantas(effectiveMode);
    const liveMode: CliSafetyMode = options.readOnlyCeiling ? 'read-only' : quantas.safetyMode;

    const configRules: readonly PermissionRule[] = [
      ...new Set([
        ...(options.permissionRules?.().rules ?? []),
        ...(options.sessionPermissionRules?.list() ?? []),
      ]),
    ];
    const legacyTrusted = (options.trustedTools ?? []).map((toolName) =>
      parsePermissionRuleSpec(toolName, 'session', 'allow')
    );
    const legacyDenied = (options.deniedTools ?? []).map((toolName) =>
      parsePermissionRuleSpec(toolName, 'session', 'deny')
    );
    const sessionRules: PermissionRule[] = [...sessionAllowRules].map((toolName) =>
      parsePermissionRuleSpec(toolName, 'session', 'allow')
    );
    // deny union first (deny rules win regardless of list order), then
    // allow/ask; trusted/allowed duplicates are harmless (first match wins
    // per level).
    const ruleTable: readonly PermissionRule[] = [
      ...configRules.filter((rule) => rule.level === 'deny'),
      ...legacyDenied,
      ...configRules.filter((rule) => rule.level !== 'deny'),
      ...legacyTrusted,
      ...sessionRules,
    ];
    const resolvedRules: ResolvedPermissionRules = {
      rules: ruleTable,
      sources: options.permissionRules?.().sources ?? {},
    };

    const sideEffect = inferRequestSideEffectClass(request);
    const workspaceFileMutation = isWorkspaceFileMutation(tool.name, sideEffect);
    // G4: the hook must classify with the session's real SSH user — boards
    // default to root, where `~` is the protected /root tree.
    const deviceRemoteUser = options.device?.user?.trim() || env.MOSS_DEVICE_USER?.trim() || 'root';
    const deviceKeys = deviceTrustKeys(options.device, env);
    const deviceFullTrust =
      options.deviceTrust === 'full' ||
      isDeviceTrustEnv(env) ||
      deviceIdsMatchTrustList(deviceKeys, options.trustedDevices ?? []) ||
      deviceIdsMatchTrustList(deviceKeys, parseDeviceTrustList(env.MOSS_DEVICE_TRUST_DEVICES));
    const scopeDevices = deviceKeys.length > 0 ? deviceKeys : ['*'];
    const classification = classifyApprovalDeviceCall(
      tool.name,
      sideEffect,
      request.input,
      deviceRemoteUser
    );
    const scopeId = classification?.trust?.id;
    const deviceScopeTrusted = Boolean(
      scopeId && scopeDevices.some((key) => sessionTrustedScopes.has(`${key}\0${scopeId}`))
    );

    const settle = async (decision: ToolApprovalDecision): Promise<ToolApprovalDecision> => {
      if (
        classification &&
        decision.approved &&
        (classification.tier === 'destructive' || classification.tier === 'sensitive')
      ) {
        grantDeviceOperation(tool.name, classification.operand, request.toolCallId);
      }
      if (classification) {
        const deviceId = deviceKeys[0];
        await recordDevicePolicyDecision({
          workspaceDir: options.workspaceDir,
          ...(request.taskId ? { taskId: request.taskId } : {}),
          toolName: tool.name,
          tier: classification.tier,
          decision: decision.approved ? 'allow' : 'deny',
          signal: classification.signal,
          reason: decision.approved ? classification.reason : decision.reason,
          ...(classification.operand ? { operand: classification.operand } : {}),
          ...(deviceId ? { deviceId } : {}),
        });
      }
      return decision;
    };

    const previewEnv =
      liveInteraction === undefined
        ? env
        : { ...env, MOSS_CLI_AUTO_APPROVE: undefined, MOSS_AUTO_APPROVE: undefined };
    const previewApprovalPolicy =
      liveInteraction !== undefined ? quantas.approvalPolicy : options.approvalPolicy;

    // ── hard safety checks and facts the pure policy consumes ──
    const workspaceBlockReason = await workspaceMutationBlockReason(
      tool.name,
      workspaceFileMutation,
      request.input,
      options.workspaceDir,
      options.additionalDirectories
    );
    // O94: protected paths (.git/, ~/.ssh, shell rc, .env*, Moss config) need
    // one confirmation in EVERY mode, full included; -p denies.
    const protectedHits = findProtectedPathHits(
      tool.name,
      request.input,
      {
        cwd: options.workspaceDir || workspaceRoot,
        workspaceRoot,
        configDirs: mossConfigDirs(resolveConfigDir(env), env),
        env,
      },
      sideEffect === 'readonly'
    ).filter((hit) => !sessionProtectedGrants.has(protectedGrantKey(hit)));

    const asker = instanceAsker ?? interactiveAsker;
    const viewAsker = getCliApprovalViewAsker();
    const printMode = isApprovalPrintMode(options);
    // Which prompts this surface can actually answer. Read here, so the pure
    // policy never has to look at the terminal.
    const surface = {
      approval: (printMode || !process.stdin.isTTY) && asker === null,
      protectedPath: printMode || (!process.stdin.isTTY && asker === null && !viewAsker),
      hookAsk: printMode || (!process.stdin.isTTY && asker === null && !viewAsker),
    };

    const outcome = decideToolApproval({
      request,
      interactionMode: effectiveMode,
      safetyMode: liveMode,
      boardMode: options.boardMode?.() === true,
      readOnlyCeiling: options.readOnlyCeiling === true,
      env: previewEnv,
      trustedTools: [...(options.trustedTools ?? []), ...sessionAllowRules],
      ...(options.deniedTools ? { deniedTools: options.deniedTools } : {}),
      ...(previewApprovalPolicy ? { approvalPolicy: previewApprovalPolicy } : {}),
      rules: resolvedRules,
      workspaceTrusted: workspaceFileMutation && sessionTrustedWorkspaces.has(workspaceRoot),
      protectedHits,
      hookAsks: Boolean(hookAsks),
      device: {
        configured: Boolean(options.device),
        remoteUser: deviceRemoteUser,
        fullTrust: deviceFullTrust,
        scopeTrusted: deviceScopeTrusted,
      },
      surface,
      ...(workspaceBlockReason ? { workspaceBlockReason } : {}),
    });

    if (outcome.action === 'allow') return settle({ approved: true });

    if (outcome.action === 'deny') {
      const denial = {
        approved: false,
        denialClass: outcome.denialClass,
        denialKind: outcome.kind,
      } as const;
      switch (outcome.kind) {
        case 'workspace-block':
        case 'hard-block':
        case 'deny-rule':
          return settle({
            ...denial,
            reason: outcome.reason ?? `Tool "${tool.name}" denied.`,
          });
        case 'mode-block': {
          const modeCopy =
            effectiveMode === 'plan'
              ? // Shift+Tab only exists in the TUI; a -p run or a pipe has no such
                // key, so name the surfaces that actually exist there.
                printMode || process.stdin.isTTY !== true
                ? 'Plan mode is an exploration ceiling: relaunch with --workspace-write or --full-access, or run interactively and switch modes with /mode or Shift+Tab, to execute changes. '
                : 'Switch to "manual", "accept-edits", or "full" mode (Shift+Tab in the TUI, /mode in the REPL) to execute changes. '
              : 'The read-only ceiling only lifts with --workspace-write/--full-access. ';
          return settle({
            ...denial,
            reason: `Tool "${tool.name}" is blocked (${outcome.blockReason}). ${modeCopy}Then run "${tool.name}" again.`,
          });
        }
        case 'protected-headless': {
          const zh = isZhLocale();
          const firstHit = protectedHits[0]!;
          console.error(protectedPathHeadlessNotice(firstHit, zh));
          return settle({
            ...denial,
            reason: protectedPathHeadlessReason(firstHit, zh),
          });
        }
        case 'hook-headless': {
          const reason = hookAskHeadlessReason(hookAsks!, printMode ? 'print' : 'headless');
          if (options.detailMode !== 'quiet') console.error(`[hooks] ${reason}`);
          return settle({ ...denial, reason });
        }
        case 'approval-headless': {
          const deviceGatedAsk = outcome.deviceGatedAsk === true;
          const destructiveCopy =
            deviceGatedAsk && classification
              ? deviceDestructivePrompt({
                  toolName: tool.name,
                  tier: classification.tier === 'sensitive' ? 'sensitive' : 'destructive',
                  operand: classification.operand,
                  reason: classification.reason,
                  allowTrust: outcome.allowTrust === true,
                  ...(deviceRemoteUser ? { remoteUser: deviceRemoteUser } : {}),
                  ...(classification.trust
                    ? { trustEn: classification.trust.en, trustZh: classification.trust.zh }
                    : {}),
                  ...(deviceKeys[0] ? { deviceLabel: deviceKeys[0] } : {}),
                })
              : undefined;
          if (options.detailMode !== 'quiet' && !headlessNoticeShown) {
            console.error(
              deviceGatedAsk && isZhLocale()
                ? `[moss] 需要确认，但当前没有交互终端：${tool.name}`
                : deviceGatedAsk
                  ? `[moss] Approval required but no interactive terminal is available: ${tool.name}`
                  : formatHeadlessBlockNotice(tool.name, effectiveMode)
            );
            headlessNoticeShown = true;
          }
          return settle({
            ...denial,
            reason: destructiveCopy
              ? destructiveCopy.headlessReason
              : formatHeadlessBlockReason(tool.name, effectiveMode),
          });
        }
      }
    }

    // ── asking ──
    const preview = outcome.preview;
    let allowTrust = outcome.allowTrust;
    if (outcome.kind === 'protected') {
      const zh = isZhLocale();
      const firstHit = protectedHits[0]!;
      const view = protectedPathView(tool.name, protectedHits, zh, request.input);
      let protectedAnswer: string;
      if (viewAsker) {
        protectedAnswer = await viewAsker(view, request.abortSignal);
      } else {
        protectedAnswer = (
          await (asker ?? defaultAskUser)(protectedPathStringPrompt(view, zh), request.abortSignal)
        )
          .trim()
          .toLowerCase();
      }
      if (protectedAnswer === 'a' || protectedAnswer === 'always') {
        for (const hit of protectedHits) {
          sessionProtectedGrants.add(protectedGrantKey(hit));
          // O152 F3: do not L3-restore a path the user approved.
          noteProtectedPathApproved(hit.resolved);
        }
        // O157: the hook's own confirmation is still asked below.
        if (!hookAsks) return settle({ approved: true });
      } else if (protectedAnswer === 'y' || protectedAnswer === 'yes') {
        // O152 F3: same no-restore marking as 'a'.
        for (const hit of protectedHits) noteProtectedPathApproved(hit.resolved);
        if (!hookAsks) return settle({ approved: true });
      } else {
        return settle({
          approved: false,
          reason: protectedPathDeniedReason(firstHit, zh),
          denialClass: 'policy',
        });
      }
      // The protected confirmation never grants trust for the hook ask below.
      allowTrust = false;
    }

    const deviceGatedAsk = outcome.deviceGatedAsk;
    // O157: name the hook and its reason first; `a` approves this call only
    // (the hook asks again next time).
    const hookLines = hookAsks ? hookAskPromptLines(hookAsks) : [];
    if (hookAsks) allowTrust = false;

    const judge = request.observeApproval;
    if (
      judge &&
      !observed &&
      outcome.plainAsk &&
      !hookAsks &&
      !tool.metadata?.requiresApproval &&
      sideEffect !== 'credential' &&
      effectiveMode !== 'plan'
    ) {
      return afterPermissionRequestHook(request, async () => {
        request.abortSignal.throwIfAborted();
        const where = classification
          ? `device ${options.device?.host ?? env.MOSS_DEVICE_HOST ?? '(unspecified)'}`
          : workspaceRoot;
        // Observation cannot approve, veto or delay the user's answer.
        void Promise.resolve()
          .then(() => judge(request.input, where))
          .catch(() => {});
        return hook(request, context, true);
      });
    }

    const destructiveCopy =
      deviceGatedAsk && classification
        ? deviceDestructivePrompt({
            toolName: tool.name,
            tier: classification.tier === 'sensitive' ? 'sensitive' : 'destructive',
            operand: classification.operand,
            reason: classification.reason,
            allowTrust,
            ...(deviceRemoteUser ? { remoteUser: deviceRemoteUser } : {}),
            ...(classification.trust
              ? { trustEn: classification.trust.en, trustZh: classification.trust.zh }
              : {}),
            ...(deviceKeys[0] ? { deviceLabel: deviceKeys[0] } : {}),
          })
        : undefined;

    // Task OS §11: attach the live task context so approvals read as task
    // decisions (what/why/impact), not raw tool prompts.
    let taskCtx: TaskApprovalContext | undefined;
    if (request.taskId) {
      try {
        const { getTaskStateSnapshot, isTaskSettled } =
          await import('@rdk-moss/core/task/task-store.js');
        const snapshot = await getTaskStateSnapshot(
          options.workspaceDir ?? workspaceRoot,
          request.taskId
        );
        if (snapshot && !isTaskSettled(snapshot)) {
          taskCtx = {
            taskId: snapshot.taskId,
            goal: snapshot.goal,
            phase: snapshot.phase,
            attempt: snapshot.attempt,
            ...(snapshot.targetDeviceId || options.device?.host
              ? { targetDeviceId: snapshot.targetDeviceId ?? options.device?.host }
              : {}),
          };
        }
      } catch {
        /* task context is enrichment — approvals work without it */
      }
    }

    const basePrompt =
      destructiveCopy?.text ??
      renderCliApprovalPrompt(
        preview,
        request.input,
        {
          workspaceDir: options.workspaceDir,
          device: options.device,
          fileChanges: request.fileChanges,
        },
        taskCtx,
        { persistTrust: options.persistTrust, allowTrust }
      );
    const prompt = hookLines.length > 0 ? `${hookLines.join('\n')}\n${basePrompt}` : basePrompt;
    const baseDialog = describeApprovalDialog(preview, request.input, {
      fileChanges: request.fileChanges,
      workspaceDir: options.workspaceDir,
      device: options.device,
    });
    const policyDialog = destructiveCopy
      ? {
          ...baseDialog,
          title: destructiveCopy.title,
          subject: destructiveCopy.subject,
          detail: destructiveCopy.detail,
          question: destructiveCopy.question,
          trustOptionLabel: destructiveCopy.trustOptionLabel,
          trustOptionAvailable: true,
        }
      : baseDialog;
    const ruleDialog = outcome.askRule
      ? { ...policyDialog, trustOptionAvailable: false }
      : policyDialog;
    const dialog: ApprovalDialog = hookAsks
      ? {
          ...ruleDialog,
          detail: [...hookLines, ...policyDialog.detail],
          trustOptionLabel: isZhLocale()
            ? '是，仅这一次（该钩子下次仍会要求确认）'
            : 'Yes, this time (the hook will ask again next time)',
          trustOptionAvailable: true,
        }
      : ruleDialog;
    // Precedence: a structured UI (which renders the dialog itself) wins over
    // the flattened-prompt asker; headless/tests keep using the string path.
    let answer: string;
    if (viewAsker) {
      const view = buildCliApprovalView(dialog);
      const rawAnswer = await viewAsker(view, request.abortSignal);
      answer =
        view.options.find((option) => option.key === rawAnswer.trim())?.answer ??
        normalizeApprovalAnswer(rawAnswer);
    } else {
      answer = (await (asker ?? defaultAskUser)(prompt, request.abortSignal, dialog))
        .trim()
        .toLowerCase();
    }

    // "Yes, but let me add something first": run the tool, and the UI stages the
    // composer for the user's follow-up. Not a session-wide trust grant.
    if (answer === 'amend') {
      return settle({ approved: true });
    }
    // O157: y / a approve this one call and grant nothing; anything else is n.
    if (hookAsks) {
      if (answer === 'y' || answer === 'yes' || answer === 'a' || answer === 'always') {
        return settle({ approved: true });
      }
      return settle({
        approved: false,
        reason: hookAskDeniedReason(tool.name, hookAsks),
        denialClass: 'user',
      });
    }
    if (answer === 'a' || answer === 'always') {
      if (!allowTrust) return settle({ approved: true });
      if (deviceGatedAsk) {
        // Trust this command scope on this device, not every destructive call.
        const trustedScope = classification?.trust?.id;
        if (trustedScope) {
          for (const key of scopeDevices) sessionTrustedScopes.add(`${key}\0${trustedScope}`);
        }
      } else if (sideEffect === 'device_mutation') {
        // A free-form device tool can also perform dangerous operations. An
        // ordinary approval never creates an implicit allow for the tool.
        return settle({ approved: true });
      } else if (options.sessionPermissionRules) {
        const granted = isWorkspaceTrustEligible(preview)
          ? workspaceFileMutationTools()
          : [tool.name];
        for (const name of granted) {
          const exists = options.sessionPermissionRules
            .list()
            .some(
              (rule) => rule.level === 'allow' && rule.toolName === name && !rule.operandPattern
            );
          if (!exists) {
            options.sessionPermissionRules.add({
              ...parsePermissionRuleSpec(name, 'session', 'allow'),
              ...(isWorkspaceTrustEligible(preview) ? { workspaceFileOnly: true } : {}),
            });
          }
        }
      } else if (isWorkspaceTrustEligible(preview)) {
        sessionTrustedWorkspaces.add(workspaceRoot);
      } else {
        sessionAllowRules.add(tool.name);
      }
      if (options.persistTrust && !deviceGatedAsk) persistAllowRule(preview, tool.name);

      return settle({ approved: true });
    }
    if (answer === 'y' || answer === 'yes') {
      return settle({ approved: true });
    }
    if (deviceGatedAsk && isZhLocale()) {
      return settle({ approved: false, reason: `用户拒绝了 ${tool.name}。`, denialClass: 'user' });
    }
    return settle({
      approved: false,
      reason: `User denied ${tool.name}.`,
      denialClass: 'user',
    });
  };
  const configurable: CliToolApprovalHook = (request, context) => hook(request, context);
  configurable.setAsker = (asker: AskUser | null) => {
    instanceAsker = asker;
    return () => {
      if (instanceAsker === asker) instanceAsker = null;
    };
  };
  configurable.setInteractionModeResolver = (resolve: (() => CliInteractionMode) | null) => {
    instanceInteractionMode = resolve;
    return () => {
      if (instanceInteractionMode === resolve) instanceInteractionMode = null;
    };
  };
  return configurable;
}
