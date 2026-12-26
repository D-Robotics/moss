#!/usr/bin/env node
/**
 * The single entry point for moss verification.
 *
 * CI partitions the same gate developers run locally. The minute budget is
 * per CI shard, including cold checks. See docs/design/ci-and-verify.md.
 *
 *   npm run verify            # complete unsharded gate
 *   npm run verify:quick      # static + smoke, for a quick sanity check
 *   npm run check             # static only
 *   npm run smoke             # build + CLI smoke
 *
 * Usage: node scripts/verify/cli.mjs [options]
 *   --stage <list>       comma-separated stage names (default: the fast gate)
 *   --clean              remove dist/ first (build stage)
 *   --budget <seconds>   gate time budget; CI fails above it (0 disables)
 *   --shard <i>/<n>      run only shard i of n of the default gate (CI parallelism)
 *   --no-deps            run only the named stages (no dependencies)
 *   --dry-run            print the plan without running
 *   --help
 */
import fs from 'node:fs';
import { formatDuration, isGithubActions, annotateError } from './lib/proc.mjs';
import { stage as staticStage } from './stages/static.mjs';
import { stage as structureStage } from './stages/structure.mjs';
import { stage as loadOrderStage } from './stages/load-order.mjs';
import { stage as sessionsEngineStage } from './stages/sessions-engine.mjs';
import { stage as modelMetadataStage } from './stages/model-metadata.mjs';
import { stage as publishContractStage } from './stages/publish-contract.mjs';
import { stage as buildStage } from './stages/build.mjs';
import { stage as smokeStage } from './stages/smoke.mjs';
import { stage as examplesStage } from './stages/examples.mjs';
import { stage as hooksContractStage } from './stages/hooks-contract.mjs';
import { stage as steeringIntentStage } from './stages/steering-intent.mjs';
import { stage as harnessInjectionStage } from './stages/harness-injection.mjs';
import { stage as loopGuardDefaultsStage } from './stages/loop-guard-defaults.mjs';
import { stage as commandExtrasStage } from './stages/command-extras.mjs';
import { stage as reasoningFollowUpStage } from './stages/reasoning-follow-up.mjs';
import { stage as verificationGateStage } from './stages/verification-gate.mjs';
import { stage as reviewPipelineStage } from './stages/review-pipeline.mjs';
import { stage as clipboardPasteStage } from './stages/clipboard-paste.mjs';
import { stage as compactionHistoryStage } from './stages/compaction-history.mjs';
import { stage as compactionSummaryStage } from './stages/compaction-summary.mjs';
import { stage as compactionTimeoutFallbackStage } from './stages/compaction-timeout-fallback.mjs';
import { stage as compactionWindowClampStage } from './stages/compaction-window-clamp.mjs';
import { stage as windowEconomicsStage } from './stages/window-economics.mjs';
import { stage as tinyWindowSurfaceStage } from './stages/tiny-window-surface.mjs';
import { stage as tinyWindowCliBootStage } from './stages/tiny-window-cli-boot.mjs';
import { stage as tinyWindowDiagnosticsStage } from './stages/tiny-window-diagnostics.mjs';
import { stage as tinyWindowTuiNoticeStage } from './stages/tiny-window-tui-notice.mjs';
import { stage as tuiFinishStage } from './stages/tui-finish.mjs';
import { stage as tuiInteractionStage } from './stages/tui-interaction.mjs';
import { stage as transcriptNoiseStage } from './stages/transcript-noise.mjs';
import { stage as shellApprovalStage } from './stages/shell-approval.mjs';
import { stage as deviceWorkspaceStage } from './stages/device-workspace.mjs';
import { stage as readImageStage } from './stages/read-image.mjs';
import { stage as readPdfStage } from './stages/read-pdf.mjs';
import { stage as webFetchStage } from './stages/web-fetch.mjs';
import { stage as osSandboxStage } from './stages/os-sandbox.mjs';
import { stage as shellWriteSandboxStage } from './stages/shell-write-sandbox.mjs';
import { stage as orgPolicyStage } from './stages/org-policy.mjs';
import { stage as outputStyleStage } from './stages/output-style.mjs';
import { stage as planEndStage } from './stages/plan-end.mjs';
import { stage as rulesActivationStage } from './stages/rules-activation.mjs';
import { stage as composerHintStage } from './stages/composer-hint.mjs';
import { stage as subagentResumeStage } from './stages/subagent-resume.mjs';
import { stage as subagentPromptStage } from './stages/subagent-prompt-contract.mjs';
import { stage as toolSurfaceStage } from './stages/tool-surface.mjs';
import { stage as toolDefinitionContractStage } from './stages/tool-definition-contract.mjs';
import { stage as toolPromptContributionsStage } from './stages/tool-prompt-contributions.mjs';
import { stage as executionAdapterContractStage } from './stages/execution-adapter-contract.mjs';
import { stage as deviceTargetResolverStage } from './stages/device-target-resolver.mjs';
import { stage as approvalPolicyContractStage } from './stages/approval-policy-contract.mjs';
import { stage as sessionTreeStage } from './stages/session-tree.mjs';
import { stage as providerGatewayFallbacksStage } from './stages/provider-gateway-fallbacks.mjs';
import { stage as providerErrorIdentityStage } from './stages/provider-error-identity.mjs';
import { stage as imageBudgetStage } from './stages/image-budget.mjs';
import { stage as taskLedgerRevealStage } from './stages/task-ledger-reveal.mjs';
import { stage as hostDeferredToolsStage } from './stages/host-deferred-tools.mjs';
import { stage as hostAcceptanceStage } from './stages/host-acceptance.mjs';
import { stage as skillCatalogUsageStage } from './stages/skill-catalog-usage.mjs';
import { stage as toolOutputSpillStage } from './stages/tool-output-spill.mjs';
import { stage as loopCommandStage } from './stages/loop-command.mjs';
import { stage as mcpProtocolStage } from './stages/mcp-protocol.mjs';
import { stage as mcpHostApiStage } from './stages/mcp-host-api.mjs';
import { stage as rememberStage } from './stages/remember.mjs';
import { stage as startupTimingStage } from './stages/startup-timing.mjs';
import { stage as skillForkStage } from './stages/skill-fork.mjs';
import { stage as skillPolicyStage } from './stages/skill-policy.mjs';
import { stage as pluginsStage } from './stages/plugins.mjs';
import { stage as workflowStage } from './stages/workflow.mjs';
import { stage as toolLeanStage } from './stages/tool-lean.mjs';
import { offlineProbes } from './stages/offline-probes.mjs';
import { stage as skillBackgroundStage } from './stages/skill-background.mjs';
import { stage as skillHooksStage } from './stages/skill-hooks.mjs';
import { stage as skillModelInvocationStage } from './stages/skill-model-invocation.mjs';
import { stage as skillCatalogBudgetStage } from './stages/skill-catalog-budget.mjs';
import { stage as mcpResourceMentionsStage } from './stages/mcp-resource-mentions.mjs';
import { stage as skillHookOnceStage } from './stages/skill-hook-once.mjs';
import { stage as cliToolRulesStage } from './stages/cli-tool-rules.mjs';
import { stage as addDirStage } from './stages/add-dir.mjs';
import { stage as checkpointPersistStage } from './stages/checkpoint-persist.mjs';
import { stage as rewindConversationStage } from './stages/rewind-conversation.mjs';
import { stage as sessionForkStage } from './stages/session-fork.mjs';
import { stage as loopLedgerStage } from './stages/loop-ledger.mjs';
import { stage as goalPauseStage } from './stages/goal-pause.mjs';
import { stage as goalRunsStage } from './stages/goal-runs.mjs';
import { stage as acceptanceBlockedStage } from './stages/acceptance-blocked.mjs';
import { stage as goalResumeArgsStage } from './stages/goal-resume-args.mjs';
import { stage as loopHistoryStage } from './stages/loop-history.mjs';
import { stage as loopWatchStage } from './stages/loop-watch.mjs';
import { stage as loopWatchGlobStage } from './stages/loop-watch-glob.mjs';
import { stage as reviewVerdictStage } from './stages/review-verdict.mjs';
import { stage as loopStatusStage } from './stages/loop-status.mjs';
import { stage as loopPruneStage } from './stages/loop-prune.mjs';
import { stage as loopFollowStage } from './stages/loop-follow.mjs';
import { stage as loopCheckTimeoutStage } from './stages/loop-check-timeout.mjs';
import { stage as taskObservationStage } from './stages/task-observation.mjs';
import { stage as taskIntentStage } from './stages/task-intent.mjs';
import { stage as providerToolChoiceStage } from './stages/provider-tool-choice.mjs';
import { stage as versionedContextStage } from './stages/versioned-context.mjs';
import { stage as editRecoveryStage } from './stages/edit-recovery.mjs';
import { stage as loopHealthStage } from './stages/loop-health.mjs';
import { stage as runTestsVerdictStage } from './stages/run-tests-verdict.mjs';
import { stage as mcpPromptSlashStage } from './stages/mcp-prompt-slash.mjs';
import { stage as contextSurfaceStage } from './stages/context-surface.mjs';
import { stage as skillSurfaceParityStage } from './stages/skill-surface-parity.mjs';
import { stage as skillParseShapesStage } from './stages/skill-parse-shapes.mjs';
import { stage as contextEngineSelectionStage } from './stages/context-engine-selection.mjs';
import { stage as subagentCompactionStage } from './stages/subagent-compaction.mjs';
import { stage as replInterruptStage } from './stages/repl-interrupt.mjs';
import { stage as replGuidanceStage } from './stages/repl-guidance.mjs';
import { stage as helpSurfaceStage } from './stages/help-surface.mjs';
import { stage as slashDispatchStage } from './stages/slash-dispatch.mjs';
import { stage as todosViewStage } from './stages/todos-view.mjs';
import { stage as doctorBehaviorStage } from './stages/doctor-behavior.mjs';
import { stage as diagnosticsStage } from './stages/diagnostics.mjs';
import { stage as taskReviewStage } from './stages/task-review.mjs';
import { stage as taskFailReasonsStage } from './stages/task-fail-reasons.mjs';
import { embeddedRuntimeStage, embeddingParityStage } from './stages/embedded-runtime.mjs';
import { stage as taskStatusStage } from './stages/task-status.mjs';
import { stage as taskStatusJsonStage } from './stages/task-status-json.mjs';
import { stage as repairBudgetStage } from './stages/repair-budget.mjs';
import { stage as resumeBudgetStage } from './stages/resume-budget.mjs';
import { stage as resumeVerifyFirstStage } from './stages/resume-verify-first.mjs';
import { stage as taskNextStepsStage } from './stages/task-next-steps.mjs';
import { stage as taskSigintStage } from './stages/task-sigint.mjs';
import { stage as taskQuestionAskStage } from './stages/task-question-ask.mjs';
import { stage as runContextStage } from './stages/run-context.mjs';
import { stage as readmeParityStage } from './stages/readme-parity.mjs';
import { stage as runsLedgerStage } from './stages/runs-ledger.mjs';
import { stage as runsExportStage } from './stages/runs-export.mjs';
import { stage as runsFollowStage } from './stages/runs-follow.mjs';
import { stage as taskArtifactsStage } from './stages/task-artifacts.mjs';
import { stage as loopRunRecordStage } from './stages/loop-run-record.mjs';
import { stage as capabilitiesStage } from './stages/capabilities.mjs';
import { stage as chatRunRecordStage } from './stages/chat-run-record.mjs';
import { stage as initStage } from './stages/init.mjs';
import { stage as welcomeContextStage } from './stages/welcome-context.mjs';
import { stage as tuiWelcomeStage } from './stages/tui-welcome.mjs';
import { stage as workflowRunRecordStage } from './stages/workflow-run-record.mjs';
import { stage as runResumeStage } from './stages/run-resume.mjs';
import { stage as runModesStage } from './stages/run-modes.mjs';
import { stage as superagentLedgerStage } from './stages/superagent-ledger.mjs';
import { stage as rsiSharedStage } from './stages/rsi-shared.mjs';

const STAGES = new Map(
  [
    structureStage,
    loadOrderStage,
    sessionsEngineStage,
    modelMetadataStage,
    publishContractStage,
    staticStage,
    buildStage,
    smokeStage,
    examplesStage,
    rsiSharedStage,
    hooksContractStage,
    steeringIntentStage,
    harnessInjectionStage,
    verificationGateStage,
    reviewPipelineStage,
    clipboardPasteStage,
    compactionHistoryStage,
    compactionSummaryStage,
    compactionTimeoutFallbackStage,
    compactionWindowClampStage,
    windowEconomicsStage,
    tinyWindowSurfaceStage,
    tinyWindowCliBootStage,
    tinyWindowDiagnosticsStage,
    tinyWindowTuiNoticeStage,
    tuiFinishStage,
    tuiInteractionStage,
    transcriptNoiseStage,
    shellApprovalStage,
    deviceWorkspaceStage,
    readImageStage,
    readPdfStage,
    webFetchStage,
    osSandboxStage,
    shellWriteSandboxStage,
    orgPolicyStage,
    outputStyleStage,
    planEndStage,
    rulesActivationStage,
    composerHintStage,
    subagentPromptStage,
    subagentResumeStage,
    toolSurfaceStage,
    toolDefinitionContractStage,
    toolPromptContributionsStage,
    executionAdapterContractStage,
    deviceTargetResolverStage,
    approvalPolicyContractStage,
    sessionTreeStage,
    providerGatewayFallbacksStage,
    providerErrorIdentityStage,
    imageBudgetStage,
    taskLedgerRevealStage,
    hostDeferredToolsStage,
    hostAcceptanceStage,
    skillCatalogUsageStage,
    toolOutputSpillStage,
    loopCommandStage,
    mcpProtocolStage,
    mcpHostApiStage,
    rememberStage,
    startupTimingStage,
    skillForkStage,
    skillPolicyStage,
    pluginsStage,
    workflowStage,
    toolLeanStage,
    ...offlineProbes,
    skillBackgroundStage,
    skillHooksStage,
    skillModelInvocationStage,
    skillCatalogBudgetStage,
    mcpResourceMentionsStage,
    skillHookOnceStage,
    cliToolRulesStage,
    addDirStage,
    checkpointPersistStage,
    rewindConversationStage,
    sessionForkStage,
    loopLedgerStage,
    goalPauseStage,
    goalRunsStage,
    acceptanceBlockedStage,
    goalResumeArgsStage,
    loopHistoryStage,
    loopWatchStage,
    loopWatchGlobStage,
    reviewVerdictStage,
    loopStatusStage,
    loopPruneStage,
    loopFollowStage,
    loopCheckTimeoutStage,
    taskObservationStage,
    taskIntentStage,
    providerToolChoiceStage,
    versionedContextStage,
    editRecoveryStage,
    loopGuardDefaultsStage,
    reasoningFollowUpStage,
    commandExtrasStage,
    loopHealthStage,
    runTestsVerdictStage,
    mcpPromptSlashStage,
    contextSurfaceStage,
    skillSurfaceParityStage,
    skillParseShapesStage,
    contextEngineSelectionStage,
    subagentCompactionStage,
    replInterruptStage,
    replGuidanceStage,
    helpSurfaceStage,
    slashDispatchStage,
    todosViewStage,
    doctorBehaviorStage,
    diagnosticsStage,
    taskReviewStage,
    taskStatusStage,
    taskStatusJsonStage,
    repairBudgetStage,
    resumeBudgetStage,
    resumeVerifyFirstStage,
    taskNextStepsStage,
    taskSigintStage,
    taskQuestionAskStage,
    runContextStage,
    readmeParityStage,
    runsLedgerStage,
    runsExportStage,
    runsFollowStage,
    taskArtifactsStage,
    loopRunRecordStage,
    capabilitiesStage,
    chatRunRecordStage,
    initStage,
    welcomeContextStage,
    tuiWelcomeStage,
    workflowRunRecordStage,
    runResumeStage,
    runModesStage,
    superagentLedgerStage,
    taskFailReasonsStage,
    embeddedRuntimeStage,
    embeddingParityStage,
  ].map((stage) => [stage.name, stage])
);

const ORDER = [...STAGES.keys()];
const FAST_GATE = [
  'edit-recovery',
  'loop-guard-defaults',
  'reasoning-follow-up',
  'command-extras',
  'structure',
  'load-order',
  'sessions-engine',
  'model-metadata',
  'publish-contract',
  'static',
  'smoke',
  'examples',
  'hooks-contract',
  'steering-intent',
  'harness-injection',
  'verification-gate',
  'review-pipeline',
  'clipboard-paste',
  'compaction-history',
  'compaction-summary',
  'compaction-timeout-fallback',
  'compaction-window-clamp',
  'window-economics',
  'tiny-window-surface',
  'tiny-window-cli-boot',
  'tiny-window-diagnostics',
  'tiny-window-tui-notice',
  'tui-finish',
  'tui-interaction',
  'transcript-noise',
  'shell-approval',
  'device-workspace',
  'read-image',
  'read-pdf',
  'web-fetch',
  'os-sandbox',
  'shell-write-sandbox',
  'org-policy',
  'output-style',
  'plan-end',
  'rules-activation',
  'composer-hint',
  'subagent-prompt-contract',
  'subagent-resume',
  'tool-surface',
  'tool-definition-contract',
  'tool-prompt-contributions',
  'execution-adapter-contract',
  'device-target-resolver',
  'approval-policy-contract',
  'session-tree',
  'provider-gateway-fallbacks',
  'provider-error-identity',
  'image-budget',
  'task-ledger-reveal',
  'host-deferred-tools',
  'task-intent',
  'provider-tool-choice',
  'goal-runs',
  'acceptance-blocked',
  'host-acceptance',
  'goal-resume-args',
  'loop-history',
  'loop-watch',
  'loop-watch-glob',
  'review-verdict',
  'loop-status',
  'loop-prune',
  'loop-follow',
  'loop-check-timeout',
  'loop-health',
  'skill-catalog-usage',
  'tool-output-spill',
  'loop-command',
  'session-fork',
  'loop-ledger',
  'mcp-protocol',
  'mcp-host-api',
  'remember',
  'startup-timing',
  'skill-fork',
  'skill-policy',
  'plugins',
  'workflow',
  'tool-lean',
  ...offlineProbes.map((stage) => stage.name),
  'skill-background',
  'skill-hooks',
  'run-tests-verdict',
  'mcp-prompt-slash',
  'context-surface',
  'skill-surface-parity',
  'skill-parse-shapes',
  'context-engine-selection',
  'subagent-compaction',
  'goal-pause',
  'repl-interrupt',
  'repl-guidance',
  'help-surface',
  'slash-dispatch',
  'todos-view',
  'doctor-behavior',
  'diagnostics',
  'task-review',
  'task-status',
  'task-status-json',
  'repair-budget',
  'resume-budget',
  'resume-verify-first',
  'task-next-steps',
  'task-sigint',
  'task-question-ask',
  'run-context',
  'readme-parity',
  'runs-ledger',
  'runs-export',
  'runs-follow',
  'task-artifacts',
  'loop-run-record',
  'capabilities',
  'chat-run-record',
  'init',
  'welcome-context',
  'tui-welcome',
  'workflow-run-record',
  'run-resume',
  'run-modes',
  'superagent-ledger',
  'task-fail-reasons',
  'embedded-runtime',
  'embedding-parity',
];
const DEFAULT_BUDGET_SECONDS = 60;

const HELP = `Usage: node scripts/verify/cli.mjs [options]

Default gate: ${FAST_GATE.join(', ')} (plus the build dependency)

Stages: ${ORDER.join(', ')}

Options:
  --stage <list>     comma-separated stage names (default: fast gate)
  --clean            remove dist/ first (build stage)
  --budget <seconds> gate time budget; CI fails above it (0 disables)
  --shard <i>/<n>  run only shard i of n of the default gate (CI sets VERIFY_SHARD)
  --no-deps          do not add stage dependencies
  --dry-run          print the plan without running
  --help             show this help
`;

function fail(error) {
  console.error(`[verify] ${error}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    stages: null,
    clean: false,
    budget: undefined,
    noDeps: false,
    dryRun: false,
    help: false,
    shard: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${arg} requires a value`);
      i += 1;
      return value;
    };
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--clean') {
      options.clean = true;
    } else if (arg === '--no-deps') {
      options.noDeps = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--stage' || arg === '--stages') {
      options.stages = nextValue();
    } else if (arg.startsWith('--stage=') || arg.startsWith('--stages=')) {
      options.stages = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--shard') {
      options.shard = parseShard(nextValue());
    } else if (arg.startsWith('--shard=')) {
      options.shard = parseShard(arg.slice('--shard='.length));
    } else if (arg === '--budget') {
      options.budget = parseBudget(nextValue());
    } else if (arg.startsWith('--budget=')) {
      options.budget = parseBudget(arg.slice('--budget='.length));
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function parseShard(raw) {
  const match = /^(\d+)\/(\d+)$/.exec(String(raw ?? '').trim());
  if (!match) fail('--shard requires i/n, e.g. 1/2');
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) fail('--shard index must be between 1 and n');
  return { index, total };
}

function parseBudget(raw) {
  if (!/^\d+$/.test(raw)) fail('--budget requires a non-negative integer (seconds)');
  return Number(raw);
}

function requestedStages(options) {
  if (options.stages === null) return [...FAST_GATE];
  const names = options.stages
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) fail('--stage needs at least one stage name');
  for (const name of names) {
    if (!STAGES.has(name)) fail(`unknown stage: ${name} (known: ${ORDER.join(', ')})`);
  }
  return names;
}

function resolveStages(names, noDeps) {
  const wanted = new Set(names);
  if (!noDeps) {
    const queue = [...names];
    while (queue.length > 0) {
      const stage = STAGES.get(queue.pop());
      for (const dependency of stage.requires) {
        if (wanted.has(dependency)) continue;
        wanted.add(dependency);
        queue.push(dependency);
      }
    }
  }
  return ORDER.filter((name) => wanted.has(name));
}

function shardStages(names, { index, total }) {
  // Keep small local splits compatible. With three or more workers, a cold
  // static check fills a worker by itself and never needs a build.
  if (total < 3) {
    return names.filter(
      (name, i) => name === 'static' || name === 'build' || i % total === index - 1
    );
  }
  if (index === 1) return ['static'];
  const probes = names.filter((name) => name !== 'static' && name !== 'build');
  // Co-locate the structure snapshot and its reader. Each runner builds its
  // own dist/ via normal dependency resolution, with no shared build artifacts.
  return probes.filter((name, i) => {
    const owner = name === 'load-order' ? probes.indexOf('structure') : i;
    return owner % (total - 1) === index - 2;
  });
}

/** How many independent stages may run at once (VERIFY_CONCURRENCY overrides). */
function resolveConcurrency(raw) {
  const parsed = raw === undefined ? 4 : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return 4;
  return Math.max(1, Math.floor(parsed));
}

/**
 * The startup-timing stage asserts millisecond thresholds, so it runs alone: a
 * busy pool would make its measurement depend on who else is compiling. Other
 * process-starting stages (smoke drives a PTY but checks version/help output)
 * share the pool.
 */
const EXCLUSIVE_STAGES = new Set([
  'startup-timing',
  // Mutates process.env.HOME for its temp discovery roots; running it inside
  // the parallel pool made unrelated stages (npm cache, user config) race it.
  'skill-surface-parity',
  // Packs the tree for its file list. It is read-only today; it stays out of
  // the pool because an npm that runs `prepare` despite --ignore-scripts would
  // rebuild dist/ while other stages are reading it.
  'publish-contract',
]);

async function main() {
  // CLI probes use fixtures. Ignore any Jev service configured in the developer environment.
  process.env.MOSS_JEV_ENABLED = '0';
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const shardInput =
    options.shard ?? (process.env.VERIFY_SHARD ? parseShard(process.env.VERIFY_SHARD) : undefined);
  const requested = requestedStages(options);
  const sharded =
    shardInput && options.stages === null ? shardStages(requested, shardInput) : requested;
  if (shardInput && options.stages === null) {
    console.log(
      `[verify] shard ${String(shardInput.index)}/${String(shardInput.total)}: ${String(sharded.length)} stages`
    );
  }
  const stages = resolveStages(sharded, options.noDeps);
  if (options.clean && !stages.includes('build')) {
    fail('--clean only applies to the build stage');
  }

  const isDefaultGate = options.stages === null;
  const budget =
    options.budget ??
    (process.env.VERIFY_BUDGET_SECONDS === undefined
      ? isDefaultGate
        ? DEFAULT_BUDGET_SECONDS
        : 0
      : Number(process.env.VERIFY_BUDGET_SECONDS));

  if (options.dryRun) {
    console.log(`[verify] plan: ${stages.join(', ')}`);
    for (const name of stages) console.log(`[verify] ${name}: ${STAGES.get(name).description}`);
    return 0;
  }

  console.log(`[verify] gate: ${stages.join(', ')}`);
  const results = [];
  const startedAt = Date.now();
  let failed = null;

  // Scheduler: a stage starts as soon as its `requires` are done. `static` and
  // `build` are independent (one reads sources, the other writes dist/), so they
  // overlap; after build the probe stages run in a small pool instead of one by
  // one. Timing/PTY stages stay exclusive. A failure stops new launches and lets
  // the in-flight stages finish, so the summary never shows a half-run stage as ok.
  const concurrency = resolveConcurrency(process.env.VERIFY_CONCURRENCY);
  // Start the long PTY observation window as soon as its build is ready.
  // Keep the plan/report order stable and overlap the wait with other probes.
  const pending = stages.includes('repl-interrupt')
    ? ['repl-interrupt', ...stages.filter((name) => name !== 'repl-interrupt')]
    : [...stages];
  const completed = new Set();
  const running = new Map();

  const launch = (name) => {
    const stage = STAGES.get(name);
    const context = {
      root: process.cwd(),
      stageName: name,
      clean: options.clean,
    };
    console.log(`[verify] ${name}: ${stage.description}`);
    const stageStartedAt = Date.now();
    const promise = (async () => {
      let result;
      try {
        result = await stage.run(context);
      } catch (error) {
        result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
      const durationMs = Date.now() - stageStartedAt;
      results.push({ name, ok: result.ok, durationMs });
      if (!result.ok) {
        failed = { name, durationMs, detail: result.detail };
        console.error(
          `[verify] FAIL ${name} after ${formatDuration(durationMs)}: ${result.detail ?? 'unknown'}`
        );
        annotateError(`verify: ${name} failed`, result.detail ?? `${name} failed`);
      } else {
        console.log(`[verify] ok ${name} in ${formatDuration(durationMs)}`);
      }
      completed.add(name);
      running.delete(name);
    })();
    running.set(name, promise);
  };

  while (pending.length > 0 || running.size > 0) {
    if (!failed) {
      for (;;) {
        const ready = (name) =>
          STAGES.get(name).requires.every(
            (dependency) =>
              completed.has(dependency) || (options.noDeps && !stages.includes(dependency))
          );
        // Exclusive stages (timing-sensitive) run alone; deferring them until no
        // ordinary stage is pending keeps the pool busy instead of idling while
        // they hold the machine.
        const ordinaryIndex = pending.findIndex(
          (name) => !EXCLUSIVE_STAGES.has(name) && ready(name)
        );
        if (ordinaryIndex === -1) {
          const exclusiveIndex = pending.findIndex(
            (name) => EXCLUSIVE_STAGES.has(name) && ready(name)
          );
          if (exclusiveIndex === -1) break;
          if (running.size > 0) break;
          const name = pending[exclusiveIndex];
          pending.splice(exclusiveIndex, 1);
          launch(name);
          break;
        }
        if (running.size >= concurrency) break;
        const name = pending[ordinaryIndex];
        pending.splice(ordinaryIndex, 1);
        launch(name);
      }
    }
    if (running.size === 0) {
      if (failed) break;
      // Only reachable when a stage names a dependency that is not in this run.
      const stuck = pending[0];
      failed = {
        name: stuck,
        durationMs: 0,
        detail: `dependency was not scheduled for ${stuck}`,
      };
      console.error(`[verify] FAIL ${failed.detail}`);
      break;
    }
    await Promise.race([...running.values()]);
  }

  const totalMs = Date.now() - startedAt;
  console.log('[verify] summary');
  const summaryLines = [
    '## Verification gate',
    '',
    '| stage | result | duration |',
    '| --- | --- | --- |',
  ];
  for (const name of stages) {
    const result = results.find((entry) => entry.name === name);
    if (result) {
      console.log(
        `  ${name.padEnd(12)} ${result.ok ? 'ok  ' : 'FAIL'} ${formatDuration(result.durationMs)}`
      );
      summaryLines.push(
        `| ${name} | ${result.ok ? 'ok' : 'FAIL'} | ${formatDuration(result.durationMs)} |`
      );
    } else {
      console.log(`  ${name.padEnd(12)} not run`);
      summaryLines.push(`| ${name} | not run | - |`);
    }
  }

  const slowest = [...results]
    .sort((left, right) => right.durationMs - left.durationMs)
    .slice(0, 5)
    .map((entry) => `${entry.name} ${formatDuration(entry.durationMs)}`)
    .join(', ');
  if (slowest) console.log(`[verify] slowest stages: ${slowest}`);

  let budgetExceeded = false;
  let budgetNote = 'no budget';
  if (budget > 0) {
    budgetNote = `budget ${budget}s`;
    if (totalMs > budget * 1000) {
      budgetExceeded = true;
      const message = `gate over budget: ${formatDuration(totalMs)} > ${budget}s`;
      if (isGithubActions()) {
        annotateError('verify: over budget', message);
        console.error(`[verify] FAIL ${message}`);
      } else {
        const note =
          isDefaultGate && !shardInput ? 'CI times each shard separately' : 'CI would fail';
        console.warn(`[verify] WARNING ${message} (${note})`);
      }
    } else {
      console.log(`[verify] budget ${budget}s: ok (${formatDuration(totalMs)})`);
    }
  }

  const failedCI = failed !== null || (budgetExceeded && isGithubActions());
  summaryLines.push(
    '',
    `Result: **${failedCI ? 'FAIL' : 'PASS'}** in ${formatDuration(totalMs)} (${budgetNote})`
  );
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) fs.appendFileSync(stepSummary, `${summaryLines.join('\n')}\n`);

  if (failedCI) {
    console.log(
      `[verify] FAIL after ${formatDuration(totalMs)} (${failed ? failed.name : 'budget'})`
    );
    return 1;
  }
  console.log(`[verify] PASS in ${formatDuration(totalMs)}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(
      `[verify] unexpected failure: ${error instanceof Error ? (error.stack ?? error.message) : error}`
    );
    annotateError(
      'verify: unexpected failure',
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  }
);
