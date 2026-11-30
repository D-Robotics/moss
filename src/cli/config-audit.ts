/** `moss config audit`: the warnings a resolved configuration earns. */

import { uiText } from '@rdk-moss/foundation/utils/ui-language.js';

import { zhConfigSource } from './config-source-label.js';
import type { ResolvedCliConfig, CliConfigAuditWarning } from './config-types.js';

function hasToolPatternWildcard(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

export function isBroadTrustedToolPattern(pattern: string): boolean {
  const compact = pattern.trim();
  if (compact === '*' || compact === '**') return true;
  if (compact === '*_*' || compact === '*__*') return true;
  if (compact.endsWith('_*') && !compact.endsWith('__*')) return true;
  return false;
}

function findConflictingToolPatterns(
  trustedTools: readonly string[],
  deniedTools: readonly string[]
): string[] {
  const denied = new Set(deniedTools);
  return trustedTools.filter((pattern) => denied.has(pattern));
}

function zhAuditSource(source: string): string {
  return zhConfigSource(source);
}

export function auditResolvedCliConfig(
  config: Pick<
    ResolvedCliConfig,
    | 'approvalPolicy'
    | 'approvalPolicySource'
    | 'safetyMode'
    | 'safetyModeSource'
    | 'trustedTools'
    | 'trustedToolsSource'
    | 'deniedTools'
    | 'deniedToolsSource'
    | 'permissions'
  > &
    Partial<Pick<ResolvedCliConfig, 'invalidReasoningBudgetEnv'>>
): CliConfigAuditWarning[] {
  const warnings: CliConfigAuditWarning[] = [];
  if (config.invalidReasoningBudgetEnv) {
    warnings.push({
      code: 'reasoningBudget.env_invalid',
      severity: 'warn',
      source: 'MOSS_REASONING_BUDGET',
      message: uiText(
        `MOSS_REASONING_BUDGET "${config.invalidReasoningBudgetEnv}" is not off|adaptive|high; using config or default adaptive`,
        `MOSS_REASONING_BUDGET「${config.invalidReasoningBudgetEnv}」不是 off|adaptive|high；已回退到配置或默认 adaptive`
      ),
    });
  }
  // v0.26 audit re-check (PRD W1 告警重校): the old blanket auto-approval
  // warning would fire for every factory-default user now that full is the
  // default. The warning only fires when the auto-approval stance came from
  // an EXPLICIT source (cli/env/config/legacy — not the derived default) AND
  // there is no deny guardrail.
  const explicitAutoApproval =
    config.approvalPolicy === 'never' &&
    config.permissions !== undefined &&
    config.permissions.source !== 'default';
  if (explicitAutoApproval) {
    warnings.push({
      code: 'approval.auto_approval',
      severity: 'warn',
      source: config.approvalPolicySource,
      message: uiText(
        `auto-approval is enabled via ${config.permissions.source} (${config.approvalPolicySource}); keep deniedTools current for risky tools`,
        `已通过 ${zhAuditSource(config.permissions.source)}（${zhAuditSource(config.approvalPolicySource)}）开启自动审批；请为高风险工具保持 \`deniedTools\``
      ),
    });
    if (config.deniedTools.length === 0) {
      warnings.push({
        code: 'approval.no_denied_tools',
        severity: 'warn',
        source: config.deniedToolsSource,
        message: uiText(
          `auto-approval has no deniedTools guardrail (${config.deniedToolsSource}); add high-risk tools or globs to deniedTools`,
          `自动审批没有 \`deniedTools\` 护栏（${zhAuditSource(config.deniedToolsSource)}）；请把高风险工具或通配加入 \`deniedTools\``
        ),
      });
    }
  } else if (
    config.approvalPolicy === 'never' &&
    config.deniedTools.length === 0 &&
    config.permissions !== undefined &&
    config.permissions.source === 'default'
  ) {
    // The new factory default (full, no deny rules): a single informational
    // nudge toward /permissions, not a warning (PRD decision 7).
    warnings.push({
      code: 'approval.full_default_no_deny',
      severity: 'warn',
      source: 'default',
      message: uiText(
        'default full mode has no deny rules; add rules with /permissions (e.g. deny read_file(./.env)) to keep sensitive tools gated',
        '默认完全访问模式没有拒绝规则；用 /permissions 添加（例如 `deny read_file(./.env)`）以继续拦截敏感工具'
      ),
    });
  }

  const conflictingPatterns = findConflictingToolPatterns(config.trustedTools, config.deniedTools);
  if (conflictingPatterns.length > 0) {
    warnings.push({
      code: 'approval.conflicting_tool_patterns',
      severity: 'warn',
      source: `${config.trustedToolsSource}, ${config.deniedToolsSource}`,
      message: uiText(
        `trustedTools also appear in deniedTools: ${conflictingPatterns.join(', ')}; deniedTools takes precedence`,
        `\`trustedTools\` 与 \`deniedTools\` 冲突：${conflictingPatterns.join('、')}；以 \`deniedTools\` 为准`
      ),
    });
  }

  const broadTrustedPatterns = config.trustedTools.filter(isBroadTrustedToolPattern);
  if (broadTrustedPatterns.length > 0) {
    warnings.push({
      code: 'trustedTools.broad_patterns',
      severity: 'warn',
      source: config.trustedToolsSource,
      message: uiText(
        `broad trusted pattern(s): ${broadTrustedPatterns.join(', ')}; prefer exact tool names or narrow server__tool globs`,
        `信任范围过宽：${broadTrustedPatterns.join(', ')}；请改用精确工具名或更窄的 server__tool 通配`
      ),
    });
  }

  const broadAllowRules = (config.permissions?.allow ?? []).filter(isOverbroadAllowRule);
  if (broadAllowRules.length > 0) {
    warnings.push({
      code: 'permissions.broad_allow_pattern',
      severity: 'warn',
      source: config.permissions?.source ?? 'config',
      message: uiText(
        `allow rule wildcard sits mid-pattern: ${broadAllowRules.join(', ')}; it matches more than intended - put the literal prefix first and end with *, e.g. exec(git log *)`,
        `allow 规则的通配不在末尾：${broadAllowRules.join('、')}；它会匹配超出预期的命令——请把字面前缀放前面并以 * 结尾，例如 exec(git log *)`
      ),
    });
  }

  return warnings;
}

/**
 * Claude Code parity (permissions §8.2): a `*` placed before the rest of the
 * pattern makes an allow rule broader than it looks - `Bash(git * main)` also
 * permits `git push main`, so Claude Code warns at startup. Moss warns through
 * doctor/onboarding instead of on every run. Trailing `*` prefix families
 * (`exec(git log *)`) and exact patterns stay silent.
 */
export function isOverbroadAllowRule(spec: string): boolean {
  const trimmed = spec.trim();
  const open = trimmed.indexOf('(');
  const close = trimmed.lastIndexOf(')');
  if (open === -1 || close < open) return false;
  const pattern = trimmed.slice(open + 1, close).trim();
  if (!pattern.includes('*')) return false;
  if (pattern === '*') return true;
  // Trailing-only wildcard: `git log *`.
  if (pattern.endsWith('*') && !pattern.slice(0, -1).includes('*')) return false;
  return true;
}

export function hasTrustedToolWildcard(config: Pick<ResolvedCliConfig, 'trustedTools'>): boolean {
  return config.trustedTools.some(hasToolPatternWildcard);
}
