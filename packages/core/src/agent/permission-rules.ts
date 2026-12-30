/**
 * v0.26 permission rules engine (W2a / T03) — pure functions, zero src-layer
 * imports (only micromatch + ../errors.js) so every branch is unit-testable.
 *
 * Behavior contract: PRD 2026-10-08
 * (docs/superpowers/plans/2026-10-08-v026-permission-model.md) W2 and design
 * §3.1/§3.2/§4 (docs/superpowers/plans/2026-10-08-v026-architecture.md).
 * The decision order lives ONLY in resolvePermissionDecision (§7-4): the
 * approval hook assembles inputs, never re-implements the ordering.
 */
import micromatch from 'micromatch';
import { ErrorCode, throwMoss } from '@rdk-moss/foundation/errors.js';

/** Rule level: deny beats ask beats allow (deny wins in ANY mode incl. full). */
export type PermissionLevel = 'allow' | 'ask' | 'deny';

/**
 * Where a rule came from: user config / workspace config / live session /
 * read-only organization policy (D9: `MOSS_POLICY_FILE`, highest priority).
 */
export type PermissionRuleSource = 'user' | 'workspace' | 'session' | 'policy';

/**
 * A single permission rule. `toolName` may carry a micromatch glob (e.g.
 * 'device_*'); `operandPattern` (the parenthesized part) matches the tool's
 * primary operand (command / path) — absent means the whole tool.
 */
export interface PermissionRule {
  level: PermissionLevel;
  toolName: string;
  operandPattern?: string;
  source: PermissionRuleSource;
  /** Internal session grant for sandboxed file edits, not other side effects. */
  workspaceFileOnly?: boolean;
}

/** Merged, ready-to-evaluate rule table plus its source files. */
export interface ResolvedPermissionRules {
  rules: readonly PermissionRule[];
  sources: { userPath?: string; workspacePath?: string; policyPath?: string };
}

/** Tool side-effect classes (mirrors core tool-types — kept literal so this
 * module stays free of src imports). */
export type RuleSideEffectClass =
  | 'readonly'
  | 'local_write'
  | 'device_mutation'
  | 'credential'
  | 'external_message'
  | 'memory_write'
  | 'runtime_state'
  | 'subagent';

/** Interaction modes (mirrors cli/interaction-mode.ts — literal for purity). */
export type RuleInteractionMode = 'manual' | 'acceptEdits' | 'plan' | 'full';

/** Everything the decision order needs, assembled by the approval hook. */
export interface PermissionDecisionInput {
  toolName: string;
  sideEffect: RuleSideEffectClass;
  /** Primary operand (exec.command / read_file.path / device_exec.command …). */
  operand?: string;
  /** Every distinct file in an edit batch, including inherited paths. */
  editPaths?: readonly string[];
  requiresApproval: boolean;
  mode: RuleInteractionMode;
  /** --read-only / MOSS_SAFETY_MODE=read-only / migrated cautious profile. */
  readOnlyCeiling: boolean;
  boardMode: boolean;
  /** Workspace file-edit auto-approval eligibility (hook computes: the
   * sandbox-enforced file-mutation tools under acceptEdits/full). */
  acceptEditsEligible?: boolean;
  /** planMode metadata of the tool (plan ceiling consults it). */
  planModeAllowed?: boolean;
  /**
   * Device safety policy tier (src/safety/device-risk.ts). Absent for tools
   * that are not device operations. `destructive` and `sensitive` are not
   * covered by full-mode auto-allow unless `deviceFullTrust` is set, the
   * call's session scope matched, or an allow rule matched.
   */
  deviceRiskTier?: 'readonly' | 'reversible' | 'sensitive' | 'destructive';
  /** Flag, env, config, or per-device allowlist. Not session command scope. */
  deviceFullTrust?: boolean;
  /** This call's trust scope was confirmed for this device earlier in the session. */
  deviceScopeTrusted?: boolean;
}

export type PermissionDecisionOutcome =
  | { decision: 'deny'; reason: string; matchedRule?: PermissionRule }
  | { decision: 'block'; reason: string }
  | { decision: 'ask'; reason?: 'device-destructive' | 'device-sensitive' }
  | { decision: 'ask-rule'; matchedRule: PermissionRule }
  | {
      decision: 'allow';
      reason: 'rule' | 'mode' | 'accept-edits' | 'board' | 'no-approval-needed';
      matchedRule?: PermissionRule;
    };

// ── parsing ──────────────────────────────────────────────────────────────────

/**
 * Parse a Tool(pattern) rule spec. Level is assigned by the caller (the same
 * spec string fills the allow/ask/deny lists).
 *
 *   'exec(npm run *)' → { toolName: 'exec', operandPattern: 'npm run *' }
 *   'edit_file'       → { toolName: 'edit_file' }  (whole-tool rule)
 *
 * Malformed specs (empty string, empty/nested parentheses, stray parens)
 * throw USER_INPUT_INVALID with the spec and source in the context.
 */
export function parsePermissionRuleSpec(
  spec: string,
  source: PermissionRuleSource,
  level: PermissionLevel = 'allow'
): PermissionRule {
  const trimmed = String(spec ?? '').trim();
  const open = trimmed.indexOf('(');
  const close = trimmed.lastIndexOf(')');
  const parens = (trimmed.match(/\(/g) ?? []).length > 0 || (trimmed.match(/\)/g) ?? []).length > 0;

  let toolName: string;
  let operandPattern: string | undefined;

  if (!parens) {
    // Bare tool name: whole-tool rule.
    toolName = trimmed;
  } else {
    const malformed =
      open === -1 ||
      close === -1 ||
      close < open ||
      (trimmed.match(/\(/g) ?? []).length !== 1 ||
      (trimmed.match(/\)/g) ?? []).length !== 1 ||
      close !== trimmed.length - 1;
    if (malformed) {
      throwMoss({
        code: ErrorCode.USER_INPUT_INVALID,
        message: `Invalid permission rule spec: "${trimmed}"`,
        hint: 'Rules look like ToolName (whole tool) or ToolName(pattern), e.g. exec(npm run *), read_file(./.env), or web_fetch(domain:example.com)',
        context: { spec: trimmed, source },
      });
    }
    toolName = trimmed.slice(0, open).trim();
    const rawPattern = trimmed.slice(open + 1, close).trim();
    if (!rawPattern) {
      throwMoss({
        code: ErrorCode.USER_INPUT_INVALID,
        message: `Invalid permission rule spec: "${trimmed}" (empty pattern)`,
        hint: 'Use the bare tool name for a whole-tool rule, or put a pattern in parentheses, e.g. exec(npm run *) or web_fetch(domain:example.com)',
        context: { spec: trimmed, source },
      });
    }
    operandPattern = rawPattern;
  }

  if (!toolName || !/^[A-Za-z0-9_.:/\-*?]+$/.test(toolName)) {
    throwMoss({
      code: ErrorCode.USER_INPUT_INVALID,
      message: `Invalid permission rule tool name: "${toolName || '(empty)'}"`,
      hint: 'Tool names must only contain letters, digits, _, ., :, /, -, *, or ?',
      context: { spec: trimmed, source },
    });
  }

  return operandPattern === undefined
    ? { level, toolName, source }
    : { level, toolName, operandPattern, source };
}

/**
 * Primary-operand extraction table (pure data mapping, design §3.1):
 * exec/device_exec/run_tests → command; file and path-bearing read tools
 * (read_image, list_directory, search_files, search_code) → path;
 * device_deploy → remote_path; move_file → source; apply_patch → the patch's
 * first file path; web_fetch → url; everything else → undefined (only the tool
 * name can match).
 */
export function extractRuleOperand(
  toolName: string,
  input: Record<string, unknown>
): string | undefined {
  if (toolName === 'exec' || toolName === 'device_exec' || toolName === 'exec_background') {
    const command = input.command ?? input.cmd ?? input.shell_command;
    return typeof command === 'string' ? command : undefined;
  }
  if (
    toolName === 'read_file' ||
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'multi_edit' ||
    toolName === 'device_file_write' ||
    toolName === 'device_file_read'
  ) {
    const p = input.path ?? input.file_path ?? input.filepath;
    return typeof p === 'string' ? p : undefined;
  }
  if (toolName === 'device_deploy') {
    const p = input.remote_path ?? input.remotePath;
    return typeof p === 'string' ? p : undefined;
  }
  if (toolName === 'move_file') {
    const s = input.source ?? input.src;
    return typeof s === 'string' ? s : undefined;
  }
  // Read-only tools with a primary path are matched by that path, exactly like the
  // file tools above. Without this, `deny read_image(./secret.png)` or
  // `deny list_directory(./private)` parsed fine yet never matched anything.
  if (
    toolName === 'read_image' ||
    toolName === 'read_pdf' ||
    toolName === 'list_directory' ||
    toolName === 'search_files' ||
    toolName === 'search_code'
  ) {
    const p = input.path ?? input.file_path ?? input.filepath;
    return typeof p === 'string' ? p : undefined;
  }
  if (toolName === 'run_tests') {
    const command = input.command;
    return typeof command === 'string' ? command : undefined;
  }
  if (toolName === 'web_fetch') {
    const url = input.url;
    return typeof url === 'string' ? url : undefined;
  }
  if (toolName === 'apply_patch' && typeof input.patch === 'string') {
    const match = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(input.patch);
    return match?.[1]?.trim() || undefined;
  }
  return undefined;
}

/**
 * Literal tool names in `rules` that no registered tool provides: a typo, a
 * renamed tool, or a rule written for a server that never connects. Such a rule
 * parses, shows up in the rule count, and then matches nothing — a deny rule in
 * that state protects nothing. Glob patterns are skipped (they cannot be checked
 * exactly) and `mcp__…` names are skipped (MCP tools register after the
 * handshake, so a startup audit would flag healthy rules).
 */
export function unmatchedRuleToolNames(
  rules: readonly PermissionRule[],
  knownToolNames: readonly string[]
): string[] {
  const known = new Set(knownToolNames.map((name) => name.toLowerCase()));
  const seen = new Set<string>();
  const unmatched: string[] = [];
  for (const rule of rules) {
    const tool = rule.toolName.trim();
    if (!tool || /[*?[\]]/.test(tool) || tool.toLowerCase().startsWith('mcp__')) continue;
    const key = tool.toLowerCase();
    if (known.has(key) || seen.has(key)) continue;
    seen.add(key);
    unmatched.push(tool);
  }
  return unmatched;
}

// ── matching ─────────────────────────────────────────────────────────────────

/** micromatch options identical to the trustedTools matcher (approval.ts). */
const TOOL_NAME_MATCH_OPTIONS = {
  contains: false,
  dot: true,
  nocase: false,
  noextglob: true,
  nonegate: true,
} as const;

function toolNameMatches(pattern: string, toolName: string): boolean {
  if (pattern === toolName) return true;
  return micromatch.isMatch(toolName, pattern, TOOL_NAME_MATCH_OPTIONS);
}

/** Host of a URL operand, tolerating a scheme-less operand. */
function operandHost(operand: string): string | undefined {
  try {
    return new URL(operand.includes('://') ? operand : `https://${operand}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** `domain:` specifier: exact host, its subdomains, or a wildcard host pattern. */
function matchDomainOperand(value: string, operand: string): boolean {
  const host = operandHost(operand);
  if (!host || !value) return false;
  const wanted = value.toLowerCase().replace(/^\./, '');
  if (host === wanted || host.endsWith(`.${wanted}`)) return true;
  return micromatch.isMatch(host, wanted, {
    dot: true,
    nocase: true,
    noextglob: true,
    nonegate: true,
  });
}

/**
 * Match one rule against a tool call. Bare rules match only the tool name;
 * pattern rules additionally require the operand to match the pattern.
 *
 * Operand semantics are PREFIX-WILDCARD (CC `Bash(npm run *)` alignment, PRD
 * W2): a pattern ending in `*` matches `prefix + anything` — including path
 * separators, so `exec(rm *)` matches `rm -rf /tmp/x`. Patterns without a
 * trailing wildcard use micromatch exact/glob matching ('./.env' or
 * 'device_exec(*)' — the bare `*` matches every operand).
 */
export function matchPermissionRule(
  rule: PermissionRule,
  toolName: string,
  operand?: string
): boolean {
  if (!toolNameMatches(rule.toolName, toolName)) return false;
  if (rule.operandPattern === undefined) return true;
  if (operand === undefined) return false;
  const pattern = rule.operandPattern;
  if (pattern === '*') return true;
  // Claude Code alignment (`WebFetch(domain:example.com)`): a `domain:` specifier
  // compares the URL host instead of the whole URL, so a migrated deny rule keeps
  // protecting the same requests. Subdomains are included; `*.example.com` works.
  const domainSpecifier = /^domain:(.+)$/i.exec(pattern);
  if (domainSpecifier) {
    return matchDomainOperand(domainSpecifier[1]!.trim(), operand);
  }
  if (pattern.endsWith('*')) {
    return operand.startsWith(pattern.slice(0, -1));
  }
  return micromatch.isMatch(operand, pattern, {
    dot: true,
    nocase: false,
    noextglob: true,
    nonegate: true,
  });
}

// ── merging ──────────────────────────────────────────────────────────────────

/**
 * Safety-directional merge of the user and workspace rule sets:
 * - deny rules union ACROSS levels (a workspace deny cannot be lifted by a
 *   user allow — deny wins at match time by ordering, so keeping both is the
 *   safe union);
 * - allow/ask rules merge with per-level dedup (exact spec identity:
 *   level + toolName + operandPattern).
 */
export function mergePermissionRuleSets(
  userRules: readonly PermissionRule[],
  workspaceRules: readonly PermissionRule[]
): PermissionRule[] {
  const specKey = (rule: PermissionRule): string =>
    `${rule.level}:${rule.toolName}:${rule.operandPattern ?? ''}`;

  const denyUnion = new Map<string, PermissionRule>();
  for (const rule of [...userRules, ...workspaceRules]) {
    if (rule.level !== 'deny') continue;
    denyUnion.set(specKey(rule), rule);
  }
  const nonDenyUnion = new Map<string, PermissionRule>();
  for (const rule of [...userRules, ...workspaceRules]) {
    if (rule.level === 'deny') continue;
    // user-wins on the same non-deny spec (user first in the loop).
    if (!nonDenyUnion.has(specKey(rule))) nonDenyUnion.set(specKey(rule), rule);
  }

  return [...denyUnion.values(), ...nonDenyUnion.values()];
}

// ── session registry (design §3.2) ───────────────────────────────────────────

/**
 * Session-scoped rule registry: /permissions add/remove and the approval
 * hook's 'a' ("don't ask again") write here; the live getter wired by
 * cli-main snapshots it per tool call so changes take effect on the very
 * next call (PRD W2 运行中生效). Pure in-memory — no IO.
 */
export class PermissionRuleRegistry {
  private sessionRules: PermissionRule[] = [];
  private readonly listeners = new Set<() => void>();

  /** Add a rule (validated spec, session source). */
  add(rule: PermissionRule): void {
    this.sessionRules.push({ ...rule, source: 'session' });
    this.notify();
  }

  /** Add from a spec string (throws USER_INPUT_INVALID on bad syntax). */
  addSpec(spec: string, level: PermissionLevel): PermissionRule {
    const rule = parsePermissionRuleSpec(spec, 'session', level);
    this.add(rule);
    return rule;
  }

  /** Remove by index or by spec identity; true when something was removed. */
  remove(indexOrSpec: number | string): boolean {
    const before = this.sessionRules.length;
    if (typeof indexOrSpec === 'number') {
      if (indexOrSpec < 0 || indexOrSpec >= this.sessionRules.length) return false;
      this.sessionRules.splice(indexOrSpec, 1);
    } else {
      const spec = indexOrSpec.trim();
      this.sessionRules = this.sessionRules.filter((rule) => {
        const identity = `${rule.toolName}${rule.operandPattern ? `(${rule.operandPattern})` : ''}`;
        return identity !== spec;
      });
    }
    if (this.sessionRules.length !== before) this.notify();
    return this.sessionRules.length !== before;
  }

  /** Current session rules (defensive copy). */
  list(): readonly PermissionRule[] {
    return [...this.sessionRules];
  }

  /** Snapshot merged with startup rules for the decision order. */
  snapshot(startupRules: readonly PermissionRule[] = []): ResolvedPermissionRules {
    return {
      rules: mergePermissionRuleSets(startupRules, this.sessionRules),
      sources: {},
    };
  }

  /** Subscribe to registry mutations; returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // listeners must not break registry mutations
      }
    }
  }
}

// ── decision order (the single authoritative implementation, §7-4) ───────────

/**
 * Plan-mode class-level gate, mirroring approval.ts's isAllowedDuringPlanMode
 * (device_mutation denied; readonly allowed; other classes need
 * planMode: 'allow' metadata). Duplicated literally to keep this module pure.
 */
function allowedDuringPlanMode(input: PermissionDecisionInput): boolean {
  if (input.sideEffect === 'device_mutation') return false;
  if (input.sideEffect === 'readonly') return true;
  return input.planModeAllowed === true;
}

function isBoardScopedSideEffect(sideEffect: RuleSideEffectClass): boolean {
  return sideEffect === 'device_mutation' || sideEffect === 'local_write';
}

/**
 * The permission decision order (the ONLY place it exists):
 *
 *   1. deny rule match — wins in ANY mode including full (PRD W2: deny 在任何
 *      模式含 full 下都赢), checked BEFORE the readonly short-circuit so
 *      read_file(.env) denies stay effective.
 *   2. mode ceilings — readOnlyCeiling blocks every non-readonly side effect
 *      (runtime_state included, stricter than plan); plan applies the
 *      class-level gate above.
 *   3. ask rules — manual/acceptEdits go interactive ('ask-rule'); full skips
 *      them (PRD decision 3); plan already fell out at step 2.
 *   4. allow rules → allow (incl. device_mutation — the old trusted-tool
 *      special case is subsumed here). An allow rule is an explicit grant,
 *      so it also covers the destructive device tier.
 *   4b. destructive device tier, unless deviceFullTrust — ask even in full
 *      mode (headless maps ask to deny). Read-only and reversible tiers
 *      fall through to the mode default.
 *   5. mode defaults — full → allow(mode); acceptEditsEligible →
 *      allow(accept-edits); boardMode + board-scoped side effect →
 *      allow(board); requiresApproval=false → allow(no-approval-needed).
 *   6. everything else → 'ask' (interactive prompt; headless denies).
 */
export function resolvePermissionDecision(
  input: PermissionDecisionInput,
  resolved: ResolvedPermissionRules
): PermissionDecisionOutcome {
  // A batch may require a stricter decision, never a new grant. One denied
  // or reviewed file binds the call; an existing allow must cover all files.
  const matches = (rule: PermissionRule) => {
    const applies = (path?: string) => matchPermissionRule(rule, input.toolName, path);
    const primary = applies(input.operand);
    if (!input.editPaths?.length || !rule.operandPattern) return primary;
    return rule.level === 'allow'
      ? primary && input.editPaths.every(applies)
      : primary || input.editPaths.some(applies);
  };
  // 1. deny rules first — before the readonly short-circuit so a deny on a
  //    readonly tool (read_file .env) cannot be bypassed by the no-approval path.
  for (const rule of resolved.rules) {
    if (rule.level !== 'deny') continue;
    if (matches(rule)) {
      return {
        decision: 'deny',
        reason: `blocked by deny rule ${rule.toolName}${
          rule.operandPattern ? `(${rule.operandPattern})` : ''
        } (${rule.source})`,
        matchedRule: rule,
      };
    }
  }

  // 2. mode ceilings.
  if (input.readOnlyCeiling) {
    if (input.sideEffect !== 'readonly') {
      return {
        decision: 'block',
        reason:
          'read-only ceiling: only read-only tools run in this mode (stricter than plan — runtime_state included)',
      };
    }
    // readonly under the ceiling: still honor the no-approval shortcut below.
  } else if (input.mode === 'plan' && !allowedDuringPlanMode(input)) {
    return {
      decision: 'block',
      reason: 'plan mode: code exploration and planning only',
    };
  }

  // readonly tools need no approval — short-circuit right after the deny
  // check (and the plan ceiling) so read_file denies stay effective (§7-4).
  // Sensitive device reads (shadow, private keys) stay gated even though the
  // tool's side effect is readonly.
  if (
    !input.requiresApproval &&
    input.sideEffect === 'readonly' &&
    input.deviceRiskTier !== 'sensitive'
  ) {
    return { decision: 'allow', reason: 'no-approval-needed' };
  }

  // 3. ask rules (full skips user/workspace ask rules — PRD decision 3).
  // A POLICY ask rule is different: it is an organization control, not a user
  // preference, so `--full-access` must not silently auto-approve it.
  if (input.mode !== 'full' || !input.readOnlyCeiling) {
    for (const rule of resolved.rules) {
      if (rule.level !== 'ask') continue;
      if (input.mode === 'full' && rule.source !== 'policy') continue;
      if (matches(rule)) {
        return { decision: 'ask-rule', matchedRule: rule };
      }
    }
  }

  // 4. allow rules.
  for (const rule of resolved.rules) {
    if (rule.level !== 'allow') continue;
    if (rule.workspaceFileOnly && input.acceptEditsEligible !== true) continue;
    if (matches(rule)) {
      return { decision: 'allow', reason: 'rule', matchedRule: rule };
    }
  }

  // 4b. Destructive and sensitive device operations are not part of full-mode
  //     auto-allow. Explicit allow rules already returned above. Plan mode and
  //     the read-only ceiling have already blocked non-readonly work; sensitive
  //     reads are readonly, so they are gated here in every mode including plan.
  if (
    (input.deviceRiskTier === 'destructive' || input.deviceRiskTier === 'sensitive') &&
    input.deviceFullTrust !== true &&
    input.deviceScopeTrusted !== true
  ) {
    return {
      decision: 'ask',
      reason: input.deviceRiskTier === 'sensitive' ? 'device-sensitive' : 'device-destructive',
    };
  }

  // 5. mode defaults.
  if (input.mode === 'full' && !input.readOnlyCeiling) {
    return { decision: 'allow', reason: 'mode' };
  }
  if (input.mode === 'acceptEdits' && input.acceptEditsEligible === true) {
    return { decision: 'allow', reason: 'accept-edits' };
  }
  if (input.boardMode && isBoardScopedSideEffect(input.sideEffect)) {
    return { decision: 'allow', reason: 'board' };
  }
  if (!input.requiresApproval) {
    return { decision: 'allow', reason: 'no-approval-needed' };
  }

  // 6. everything else: interactive ask (the hook maps this to the asker;
  // headless runs deny here with the new full-mode guidance).
  return { decision: 'ask' };
}
