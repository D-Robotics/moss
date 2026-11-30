/**
 * Approval policy: the pure decision table for whether a tool call is allowed,
 * denied, or must be confirmed.
 *
 * This module never reads readline, ink, the terminal, process-global UI state,
 * or a config file. The CLI adapter assembles the facts (mode, rule table,
 * protected-path hits, surface capabilities) and renders prompts, persistence,
 * and logs from the decision this module returns. Hosts embedding the agent can
 * reuse the same decision without the CLI.
 */
import * as path from 'node:path';
import micromatch from 'micromatch';
import type { DenialClass } from '@rdk-moss/contracts/tool-denial.js';
import { isCommandDangerous } from '@rdk-moss/foundation/safety/channel-safety.js';
import {
  classifyDeviceOperation,
  type DeviceRiskClassification,
} from '@rdk-moss/foundation/safety/device-risk.js';
import { sanitizeSecrets } from '@rdk-moss/foundation/safety/secret-sanitizer.js';
import { isReadonlyExecCommand } from '@rdk-moss/foundation/safety/readonly-command.js';
import type { Tool, ToolSideEffectClass } from '../tools/tool-types.js';
import type { ToolApprovalRequest } from './agent-hooks.js';
import {
  extractRuleOperand,
  resolvePermissionDecision,
  type ResolvedPermissionRules,
} from './permission-rules.js';

/** Safety ceiling for approvals; mirrors the CLI `--read-only`… flags. */
export type ApprovalSafetyMode = 'read-only' | 'workspace-write' | 'full-access';

/** Interaction mode; the primary permission axis (manual/acceptEdits/plan/full). */
export type ApprovalInteractionMode = 'manual' | 'acceptEdits' | 'plan' | 'full';

/** Compatibility approval switch kept from the pre-mode config. */
export type ApprovalPolicySetting = 'prompt' | 'never';

/**
 * Structured decision preview. A UI does not have to re-parse prompt text to
 * recover what is being approved.
 */
export interface ToolApprovalPreview {
  toolName: string;
  sideEffect: ToolSideEffectClass;
  safetyMode: ApprovalSafetyMode;
  inputPreview: string;
  decisionContext: string;
  requiresApproval: boolean;
  trusted: boolean;
  trustedPattern?: string;
  denied: boolean;
  deniedPattern?: string;
  autoApproved: boolean;
  boardAutoApproved: boolean;
  /** True only for sandbox-enforced workspace file mutation tools. */
  workspaceFileMutation: boolean;
  /** True only when accept-edits may approve this exact operation class. */
  acceptEditsEligible: boolean;
  /** Hard block reason that no trust or auto-approval mode may bypass. */
  hardBlockReason?: string;
}

/** Facts the calling surface knows about the device policy for this call. */
export interface ApprovalDeviceFacts {
  configured: boolean;
  /** SSH user the device policy classifies against (boards default to root). */
  remoteUser?: string;
  /** `--trust-device`, `MOSS_DEVICE_TRUST=full`, or a trustedDevices match. */
  fullTrust: boolean;
  /** A session grant already covers this classification scope. */
  scopeTrusted: boolean;
}

/**
 * Which prompts this surface can actually answer. The adapter derives these
 * from TTY/asker/host-view presence; the policy only consumes the result, so
 * it stays free of process-global UI reads.
 */
export interface ApprovalSurfaceFacts {
  /** No UI can answer an ordinary permission prompt. */
  approval: boolean;
  /** No UI can answer a protected-path prompt. */
  protectedPath: boolean;
  /** No UI can answer a PreToolUse hook ask. */
  hookAsk: boolean;
}

export interface ApprovalPolicyInput {
  request: ToolApprovalRequest;
  /** Effective interaction mode after the host folds startup flags and config. */
  interactionMode: ApprovalInteractionMode;
  /** Safety mode derived from the interaction mode (read-only ceiling applied). */
  safetyMode: ApprovalSafetyMode;
  boardMode: boolean;
  readOnlyCeiling: boolean;
  env: NodeJS.ProcessEnv;
  /** `permissions.trustedTools` compatibility list. */
  trustedTools?: readonly string[];
  /** `permissions.deniedTools` compatibility list. */
  deniedTools?: readonly string[];
  /** `approvalPolicy: 'never'` compatibility switch. */
  approvalPolicy?: ApprovalPolicySetting;
  /** Ordered rule table for this call (deny rules first). */
  rules: ResolvedPermissionRules;
  /** The workspace-file family grant was already given in this session. */
  workspaceTrusted: boolean;
  /** Protected-path hits that still need confirmation. */
  protectedHits: readonly unknown[];
  /** A host PreToolUse hook asked for a human confirmation. */
  hookAsks: boolean;
  device: ApprovalDeviceFacts;
  surface: ApprovalSurfaceFacts;
  /** Workspace containment block produced by the sandbox check. */
  workspaceBlockReason?: string;
}

/** Allow outcomes carry the reason so a UI can explain the auto-approval. */
export type ApprovalAllowReason =
  | 'no-approval-needed'
  | 'trusted'
  | 'auto-approved'
  | 'board'
  | 'rule'
  | 'workspace-trust'
  | 'plan-helper';

export type ApprovalPolicyOutcome =
  | { action: 'allow'; reason: ApprovalAllowReason }
  | {
      action: 'deny';
      denialClass: DenialClass;
      kind:
        | 'workspace-block'
        | 'hard-block'
        | 'deny-rule'
        | 'mode-block'
        | 'protected-headless'
        | 'hook-headless'
        | 'approval-headless';
      /** Ready-made reason for the kinds the policy can phrase itself. */
      reason?: string;
      /** The rule/mode blocker detail the adapter renders into the final copy. */
      blockReason?: string;
      /** Set for `approval-headless`: the ask was device-risk gated. */
      deviceGatedAsk?: boolean;
      /** Set for `approval-headless`: `a` could have created a trust grant. */
      allowTrust?: boolean;
    }
  | {
      action: 'ask';
      kind: 'protected' | 'hook' | 'device' | 'normal';
      preview: ToolApprovalPreview;
      /** Device risk classification for this call, when the tool is a device tool. */
      classification: DeviceRiskClassification | null;
      /** Destructive/sensitive device tier must confirm even in full mode. */
      deviceGatedAsk: boolean;
      /** `a` may create a trust grant for this ask. */
      allowTrust: boolean;
      hookAsks: boolean;
      deviceFullTrust: boolean;
      requiresApproval: boolean;
      /** A plain ask (no ask rule reason): the host observer may run first. */
      plainAsk: boolean;
      askRule: boolean;
    };

const AUTO_APPROVE_ENV = 'MOSS_CLI_AUTO_APPROVE';
const AUTO_APPROVE_ALT_ENV = 'MOSS_AUTO_APPROVE';

const WORKSPACE_FILE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'move_file',
]);

export function inferSideEffectClass(tool: Tool): ToolSideEffectClass {
  const explicit = tool.metadata?.sideEffectClass;
  if (explicit) return explicit;
  // A name is not a safety declaration. Even apparently read-only verbs can
  // hide mutations (for example `get_and_delete` or `search_and_send`).
  return 'local_write';
}

export function inferRequestSideEffectClass(request: ToolApprovalRequest): ToolSideEffectClass {
  const sideEffect = inferSideEffectClass(request.tool);
  if (
    request.tool.name === 'exec' &&
    sideEffect === 'local_write' &&
    isReadonlyExecCommand(request.input.command)
  ) {
    return 'readonly';
  }
  return sideEffect;
}

function isBoardScopedSideEffect(sideEffect: ToolSideEffectClass): boolean {
  return sideEffect === 'device_mutation' || sideEffect === 'local_write';
}

/**
 * Plan mode always permits reads, always denies device mutation, and requires
 * metadata.planMode === 'allow' for other planning helpers. This class-level
 * deny keeps accidental device_mutation + allow metadata fail-closed.
 */
export function isAllowedDuringPlanMode(tool: Tool, sideEffect: ToolSideEffectClass): boolean {
  if (sideEffect === 'device_mutation') return false;
  if (sideEffect === 'readonly') return true;
  return tool.metadata?.planMode === 'allow';
}

function isAllowedInMode(
  mode: ApprovalSafetyMode,
  sideEffect: ToolSideEffectClass,
  boardMode = false
): boolean {
  if (sideEffect === 'readonly') return true;
  if (mode === 'read-only') return false;

  if (boardMode && isBoardScopedSideEffect(sideEffect)) return true;
  if (mode === 'workspace-write') {
    return (
      sideEffect === 'local_write' ||
      sideEffect === 'memory_write' ||
      sideEffect === 'runtime_state' ||
      sideEffect === 'subagent' ||
      sideEffect === 'external_message' ||
      sideEffect === 'device_mutation'
    );
  }
  return true;
}

/**
 * Determine if a tool requires user approval before execution.
 *
 * Special case: the 'exec' tool is approved without confirmation if its inferred
 * side effect is 'readonly' (e.g., 'exec ls', 'exec cat file.txt'). Commands with
 * side effects (e.g., 'exec rm') will require approval if side effect is not readonly.
 * See inferRequestSideEffectClass() for side effect detection logic.
 *
 * Exception: if tool metadata explicitly sets requiresApproval, that takes precedence.
 */
export function needsApproval(
  request: ToolApprovalRequest,
  sideEffect: ToolSideEffectClass
): boolean {
  if (request.tool.metadata?.requiresApproval !== undefined)
    return request.tool.metadata.requiresApproval;
  // Special case: 'exec' with detected readonly side effect doesn't need approval
  if (request.tool.name === 'exec' && sideEffect === 'readonly') return false;
  // Task OS M5: runtime_state is moss's own bookkeeping (.moss/ jsonl, task
  // contracts, evidence, todos) — an implementation detail, never a
  // user-visible mutation. Gating it on approval (which headless runs cannot
  // grant) breaks the task journey at step one; dangerous classes below
  // (local_write, device_mutation, external_message) still require approval.
  if (sideEffect === 'runtime_state') return false;
  return (
    sideEffect !== 'readonly' || request.tool.metadata?.planMode === 'requires_user_confirmation'
  );
}

export function isWorkspaceFileMutation(
  toolName: string,
  sideEffect: ToolSideEffectClass
): boolean {
  return sideEffect === 'local_write' && WORKSPACE_FILE_MUTATION_TOOLS.has(toolName);
}

export function workspaceFileMutationTools(): readonly string[] {
  return [...WORKSPACE_FILE_MUTATION_TOOLS];
}

export function isWorkspaceTrustEligible(
  preview: Pick<ToolApprovalPreview, 'workspaceFileMutation'>
): boolean {
  return preview.workspaceFileMutation;
}

export function hasAutoApproval(
  approvalPolicy: ApprovalPolicySetting | undefined,
  env: NodeJS.ProcessEnv
): boolean {
  return (
    approvalPolicy === 'never' || env[AUTO_APPROVE_ENV] === '1' || env[AUTO_APPROVE_ALT_ENV] === '1'
  );
}

export function findConfiguredToolPattern(
  toolName: string,
  patterns: readonly string[]
): string | undefined {
  return patterns.find(
    (pattern) =>
      pattern === toolName ||
      micromatch.isMatch(toolName, pattern, {
        contains: false,
        dot: true,
        nocase: false,
        noextglob: true,
        nonegate: true,
      })
  );
}

function previewInput(input: Record<string, unknown>): string {
  const raw = sanitizeSecrets(JSON.stringify(input, null, 2));
  return raw.length > 1200 ? `${raw.slice(0, 1200)}\n... [truncated ${raw.length} chars]` : raw;
}

/** Pure approval preview: what would happen for this call, without acting on it. */
export function describeToolApproval(
  request: ToolApprovalRequest,
  mode: ApprovalSafetyMode,
  env: NodeJS.ProcessEnv,
  options: {
    approvalPolicy?: ApprovalPolicySetting;
    trustedTools?: readonly string[];
    deniedTools?: readonly string[];
    boardMode?: boolean;
  } = {}
): ToolApprovalPreview {
  const sideEffect = inferRequestSideEffectClass(request);
  const deniedPattern = findConfiguredToolPattern(request.tool.name, options.deniedTools ?? []);
  const trustedPattern = findConfiguredToolPattern(request.tool.name, options.trustedTools ?? []);
  const denied = deniedPattern !== undefined;
  const trusted = trustedPattern !== undefined;
  const autoApprovalConfigured = hasAutoApproval(options.approvalPolicy, env);
  const boardMode = options.boardMode === true;
  const allowedBySafety = isAllowedInMode(mode, sideEffect, boardMode);
  const requiresApproval = needsApproval(request, sideEffect);
  const workspaceFileMutation = isWorkspaceFileMutation(request.tool.name, sideEffect);
  const acceptEditsEligible = workspaceFileMutation;
  const command =
    request.tool.name === 'exec' && typeof request.input.command === 'string'
      ? request.input.command
      : undefined;
  const dangerousCommand = command ? isCommandDangerous(command) : undefined;
  const hardBlockReason = dangerousCommand?.blocked
    ? `Blocked dangerous command: ${sanitizeSecrets(dangerousCommand.reason || 'command violates the destructive-command safety policy')}`
    : undefined;
  const autoApproved =
    !hardBlockReason && !denied && allowedBySafety && requiresApproval && autoApprovalConfigured;

  const boardAutoApproved =
    !hardBlockReason &&
    boardMode &&
    !denied &&
    allowedBySafety &&
    requiresApproval &&
    isBoardScopedSideEffect(sideEffect);
  let decisionContext = 'readonly tool; approval is not required';

  if (denied) {
    decisionContext = `Blocked by configured deniedTools (${deniedPattern}) — remove that entry from permissions.deniedTools (or its deny rule) to allow this tool; /permissions lists the active rules.`;
  } else if (hardBlockReason) {
    decisionContext = hardBlockReason;
  } else if (!allowedBySafety) {
    decisionContext = `Blocked by ${mode} safety mode. Relaunch with --full-access to allow this tool.`;
  } else if (requiresApproval && trusted) {
    decisionContext = `Trusted by configured trustedTools (${trustedPattern}). Auto-approving.`;
  } else if (requiresApproval && boardAutoApproved) {
    decisionContext = 'Auto-approved by board mode (/connect) after safety checks.';
  } else if (requiresApproval && autoApproved) {
    decisionContext = 'Auto-approved by approval policy after safety checks.';
  } else if (requiresApproval) {
    decisionContext = `Approval required by ${mode} safety mode. This tool has ${sideEffect} side effects.`;
  }

  return {
    toolName: request.tool.name,
    sideEffect,
    safetyMode: mode,
    inputPreview: previewInput(request.input),
    decisionContext,
    requiresApproval,
    trusted,
    trustedPattern,
    denied,
    deniedPattern,
    autoApproved,
    boardAutoApproved,
    workspaceFileMutation,
    acceptEditsEligible,
    ...(hardBlockReason ? { hardBlockReason } : {}),
  };
}

function stringField(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** Classify a call's device risk from the tool name, side effect, and input. */
export function classifyApprovalDeviceCall(
  toolName: string,
  sideEffect: string,
  input: Record<string, unknown>,
  remoteUser?: string
): DeviceRiskClassification | null {
  return classifyDeviceOperation({
    toolName,
    sideEffect,
    command: stringField(input, 'command'),
    path: stringField(input, 'path'),
    remotePath: stringField(input, 'remote_path', 'remotePath'),
    startCommand: stringField(input, 'start_command'),
    healthCommand: stringField(input, 'health_command'),
    ...(remoteUser ? { remoteUser } : {}),
  });
}

/**
 * The single approval decision for one tool call: allow, deny, or ask.
 *
 * Order (must match the documented permission model):
 * 1. workspace containment block, then hard dangerous-command block;
 * 2. ordered permission rules (deny beats everything, including full mode);
 * 3. protected paths confirm once in every mode;
 * 4. allow rules / mode defaults / trust grants;
 * 5. destructive and sensitive device tiers still confirm in full mode;
 * 6. otherwise ask; a surface with no prompt denies as headless.
 */
export function decideToolApproval(input: ApprovalPolicyInput): ApprovalPolicyOutcome {
  const { request } = input;
  const sideEffect = inferRequestSideEffectClass(request);
  const requiresApproval = needsApproval(request, sideEffect);
  const workspaceFileMutation = isWorkspaceFileMutation(request.tool.name, sideEffect);
  const preview = describeToolApproval(request, input.safetyMode, input.env, {
    ...(input.approvalPolicy ? { approvalPolicy: input.approvalPolicy } : {}),
    ...(input.trustedTools ? { trustedTools: input.trustedTools } : {}),
    ...(input.deniedTools ? { deniedTools: input.deniedTools } : {}),
    boardMode: input.boardMode,
  });

  // ── hard safety checks (any mode, before any policy) ──
  if (input.workspaceBlockReason) {
    return {
      action: 'deny',
      denialClass: 'policy',
      kind: 'workspace-block',
      reason: input.workspaceBlockReason,
    };
  }
  if (preview.hardBlockReason) {
    return {
      action: 'deny',
      denialClass: 'policy',
      kind: 'hard-block',
      reason: preview.hardBlockReason,
    };
  }

  const classification = classifyApprovalDeviceCall(
    request.tool.name,
    sideEffect,
    request.input,
    input.device.remoteUser
  );
  const outcome = resolvePermissionDecision(
    {
      toolName: request.tool.name,
      sideEffect,
      operand: extractRuleOperand(request.tool.name, request.input),
      requiresApproval,
      mode: input.interactionMode,
      readOnlyCeiling: input.readOnlyCeiling,
      boardMode: input.boardMode,
      acceptEditsEligible: workspaceFileMutation,
      planModeAllowed: request.tool.metadata?.planMode === 'allow',
      ...(classification ? { deviceRiskTier: classification.tier } : {}),
      ...(input.device.fullTrust ? { deviceFullTrust: true } : {}),
      ...(input.device.scopeTrusted ? { deviceScopeTrusted: true } : {}),
    },
    input.rules
  );

  if (outcome.decision === 'deny') {
    return {
      action: 'deny',
      denialClass: 'policy',
      kind: 'deny-rule',
      reason: `Tool "${request.tool.name}" ${outcome.reason}.`,
    };
  }
  if (outcome.decision === 'block') {
    return {
      action: 'deny',
      denialClass: 'mode',
      kind: 'mode-block',
      blockReason: outcome.reason,
    };
  }

  // ── protected paths: one confirmation in EVERY mode, full included ──
  if (input.protectedHits.length > 0) {
    if (input.surface.protectedPath) {
      return {
        action: 'deny',
        denialClass: 'headless',
        kind: 'protected-headless',
      };
    }
    return {
      action: 'ask',
      kind: 'protected',
      preview: askedPreview(preview, outcome.decision, input.hookAsks),
      classification,
      deviceGatedAsk: false,
      allowTrust: false,
      hookAsks: input.hookAsks,
      deviceFullTrust: input.device.fullTrust,
      requiresApproval,
      plainAsk: false,
      askRule: false,
    };
  }

  if (outcome.decision === 'allow') {
    if (!input.hookAsks) {
      return {
        action: 'allow',
        reason:
          outcome.reason === 'no-approval-needed'
            ? 'no-approval-needed'
            : preview.trusted
              ? 'trusted'
              : preview.autoApproved
                ? 'auto-approved'
                : preview.boardAutoApproved
                  ? 'board'
                  : 'rule',
      };
    }
  }

  if (input.workspaceTrusted && outcome.decision === 'ask' && !input.hookAsks) {
    return { action: 'allow', reason: 'workspace-trust' };
  }

  // read-only tools with planMode: 'allow' (planning helpers) run without a
  // second confirmation (the plan ceiling already let them through above).
  if (
    !input.hookAsks &&
    input.interactionMode === 'plan' &&
    request.tool.metadata?.planMode === 'allow'
  ) {
    return { action: 'allow', reason: 'plan-helper' };
  }

  const allowTrust = outcome.decision !== 'ask-rule' && !input.hookAsks;
  const deviceGatedAsk =
    (outcome.decision === 'ask' || outcome.decision === 'ask-rule') &&
    (classification?.tier === 'destructive' || classification?.tier === 'sensitive');

  // ── no surface can answer this ask ──
  if (input.hookAsks && input.surface.hookAsk) {
    return { action: 'deny', denialClass: 'headless', kind: 'hook-headless' };
  }
  if (input.surface.approval) {
    return {
      action: 'deny',
      denialClass: 'headless',
      kind: 'approval-headless',
      deviceGatedAsk,
      allowTrust,
    };
  }

  return {
    action: 'ask',
    kind: input.hookAsks ? 'hook' : deviceGatedAsk ? 'device' : 'normal',
    preview: askedPreview(preview, outcome.decision, input.hookAsks),
    classification,
    deviceGatedAsk,
    allowTrust,
    hookAsks: input.hookAsks,
    deviceFullTrust: input.device.fullTrust,
    requiresApproval,
    plainAsk: outcome.decision === 'ask' && !outcome.reason,
    askRule: outcome.decision === 'ask-rule',
  };
}

function askedPreview(
  preview: ToolApprovalPreview,
  decision: 'allow' | 'ask-rule' | 'ask' | 'deny' | 'block',
  hookAsks: boolean
): ToolApprovalPreview {
  if (!hookAsks && decision !== 'ask-rule') return preview;
  return {
    ...preview,
    autoApproved: false,
    boardAutoApproved: false,
    decisionContext:
      decision === 'ask-rule'
        ? 'Approval required by an ask rule.'
        : 'Approval required by a tool hook.',
  };
}

/** Workspace root used for the file-mutation containment check. */
export function workspaceTrustRoot(workspaceDir: string | undefined): string {
  return path.resolve(workspaceDir || process.cwd());
}
