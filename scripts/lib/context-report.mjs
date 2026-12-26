/**
 * First-request token breakdown for a fresh session in a small workspace.
 *
 * The sections follow the CLI assembly in `cli-main.ts` (system layers, then
 * the tools the model is actually offered). Token counts use the harness
 * estimator (`estimateTokensForText`): CJK characters / 1.5, everything else / 4.
 */
import { buildSoftwareEngineeringPromptQuick } from '@rdk-moss/contracts/prompts/software-engineering-prompt.js';
import { buildLanguagePolicyPromptQuick } from '@rdk-moss/contracts/prompts/language-policy-prompt.js';
import { buildAgentBehaviorPromptQuick } from '@rdk-moss/contracts/prompts/agent-behavior-prompt.js';
import { estimateTokensForText } from '@rdk-moss/context/tokens.js';
import { buildEnvironmentContextLayer } from '@rdk-moss/context/environment.js';
import { buildRuntimeCapabilitiesPrompt } from '@rdk-moss/context/runtime-capabilities.js';
import { MossAgent, TOOL_RESULT_HANDLING_SECTION } from '@rdk-moss/core/agent/moss-agent.js';
import { resolveSoulIdentity } from '@rdk-moss/core/agent/soul.js';
import { renderToolPromptContributions } from '@rdk-moss/core/agent/session-tool-offer.js';
import { InMemorySessionStore } from '@rdk-moss/core/session/session.js';
import { buildProviderToolDeclarations } from '@rdk-moss/core/tools/provider-tool-declarations.js';
import {
  buildMcpStableIndex,
  mcpSearchToolDeclaration,
  mcpResourceToolDeclaration,
  mcpPromptToolDeclaration,
} from '@rdk-moss/core/mcp/registry.js';
import { RDK_DOCS_SERVER_NAME, rdkDocsKnowledgeLayer } from '@rdk-moss/core/mcp/rdk-docs.js';
import { buildMossDefaultWorkflowPrompt } from '@rdk-moss/context/default-workflow.js';
import { renderModelCatalog } from '@rdk-moss/core/skills/skill-catalog.js';
import { loadSkillSnapshot } from '@rdk-moss/core/skills/skill-snapshot.js';
import { includeBundledRdkDocsSkill } from '@rdk-moss/core/skills/rdk-docs-skill.js';
import { createSkillTool } from '@rdk-moss/core/skills/skill-tool.js';
import { registerBuiltinTools } from '@rdk-moss/tools/builtin.js';
import { createModelInfoTool } from '../../dist/cli/model-info-tool.js';
import { buildAgentsMdLayer } from '../../dist/cli/project-instructions.js';
import { buildAnswerLanguageLayer } from '../../dist/cli/cli-locale.js';
import { CONSERVATIVE_DEFAULT_UNPROBED } from '../../dist/cli/config-types.js';
import { contextWindowSection } from '../../dist/cli/context-window-probe.js';
import { resolveConfigDir } from '../../dist/cli/config-env.js';
export const FRESH_SESSION_USER_MESSAGE =
  'Fix the off-by-one in src/parse.js. Expected behavior is in src/parse.test.js.';
function section(name, text) {
  return { name, tokens: estimateTokensForText(text), chars: text.length };
}

/**
 * Stable MCP index for a configured rdk-docs server. No tool counts — those
 * change when the handshake finishes and must not sit in the cached prefix.
 * Matches `buildMcpStableIndex` in cli-main, which is pushed as soon as the
 * server is configured (including `moss -p`, before npx connects).
 */
export function connectedRdkDocsMcpLayer() {
  return buildMcpStableIndex([RDK_DOCS_SERVER_NAME]);
}
/** Omit taskFlow for headless runs. Set it to false for interactive chat. */
export async function buildFreshSessionContextReport(options) {
  const rdkDocsConnected = options.rdkDocsConnected === true;
  const deviceConfigured = options.deviceConfigured === true;
  const contextTokens = options.contextTokens ?? CONSERVATIVE_DEFAULT_UNPROBED;
  const userMessage = options.userMessage ?? FRESH_SESSION_USER_MESSAGE;
  const locale = options.locale ?? 'C';
  const model = options.model?.trim() || 'context-report';
  const identity = resolveSoulIdentity({
    workspaceDir: options.workspaceDir,
    ...(options.configDir ? { configDir: options.configDir } : {}),
    model,
    ...(options.usingBundledDefault ? { usingBundledDefault: true } : {}),
  });
  const language = buildLanguagePolicyPromptQuick();
  const engineering = buildSoftwareEngineeringPromptQuick();
  const behavior = buildAgentBehaviorPromptQuick();
  const toolHandling = TOOL_RESULT_HANDLING_SECTION;
  const environment = await buildEnvironmentContextLayer(options.workspaceDir, {
    ...(options.now ? { now: () => options.now } : {}),
  });
  const agents = buildAgentsMdLayer(options.workspaceDir);
  const answerLanguage = buildAnswerLanguageLayer(locale);
  // The same discovery pass the run uses, so the report cannot undercount.
  const skillSnapshot = loadSkillSnapshot({
    workspaceDir: options.workspaceDir,
    configDir: options.configDir ?? resolveConfigDir(),
  });
  const skills = includeBundledRdkDocsSkill(skillSnapshot.skills, rdkDocsConnected);
  const skillsLayer = renderModelCatalog(skills, { contextTokens }).text ?? '';
  const mcpLayer = rdkDocsConnected ? connectedRdkDocsMcpLayer() : '';
  const rdkLayer = rdkDocsConnected
    ? rdkDocsKnowledgeLayer([{ name: RDK_DOCS_SERVER_NAME, state: 'connected' }])
    : '';
  const contextWindow = contextWindowSection(contextTokens);
  const reportOnly = async () => {
    throw new Error('Context reports never run tools or send requests');
  };
  const agent = new MossAgent({
    llmProvider: {
      id: 'context-report',
      displayName: 'context-report',
      capabilities: { streaming: false },
      complete: reportOnly,
      stream: reportOnly,
    },
    sessionStore: new InMemorySessionStore(),
    model,
    workspaceDir: options.workspaceDir,
    baseSystemPrompt: identity,
    domainPrompt: () => engineering,
    extraPromptLayers: [],
    includeLanguagePolicyPrompt: true,
    includeAgentBehaviorPrompt: true,
  });
  registerBuiltinTools(agent);
  agent.tools.replace(
    createModelInfoTool({
      provider: () => agent.config.llmProvider,
      config: () => ({ model }),
      getContextTokens: () => contextTokens,
    })
  );
  agent.tools.register(createSkillTool(skills));
  if (rdkDocsConnected) {
    for (const declaration of [
      mcpSearchToolDeclaration,
      mcpPromptToolDeclaration,
      mcpResourceToolDeclaration,
    ]) {
      agent.tools.register({
        ...declaration(RDK_DOCS_SERVER_NAME),
        metadata: { sideEffectClass: 'readonly', planMode: 'allow' },
        execute: reportOnly,
      });
    }
  }
  const userQuestions = options.userQuestions ?? options.taskFlow === false;
  const offered = agent.offeredTools({
    ...(options.taskFlow === undefined ? {} : { taskFlow: options.taskFlow }),
    deviceConfigured,
    userQuestions,
    contextWindowTokens: contextTokens,
  });
  const contributions = renderToolPromptContributions(offered);
  const runtime = buildRuntimeCapabilitiesPrompt({ tools: agent.tools.getAll() });
  const workflow = buildMossDefaultWorkflowPrompt();
  const stableLayers = [workflow, agents, answerLanguage, mcpLayer, runtime].filter(
    (layer) => layer.trim().length > 0
  );
  const dynamicLayers = [environment, rdkLayer, skillsLayer, contextWindow].filter(
    (layer) => layer.trim().length > 0
  );
  agent.config.extraPromptLayers = stableLayers;
  agent.config.dynamicPromptLayers = dynamicLayers;
  const composed = agent.composeSystemPrompt({
    omitSubagentExperts: !offered.some(
      (t) => t.name === 'create_subagent' || t.name === 'fan_out_subagents'
    ),
  });
  const stablePrompt = [composed.stable, contributions].filter(Boolean).join('\n\n');
  const systemPrompt = [stablePrompt, composed.dynamic].filter(Boolean).join('\n\n');
  const labeled = [
    section('identity', identity),
    section('language policy', language),
    section('software engineering', engineering),
    section('agent behavior', behavior),
    section('default workflow', workflow),
    section('tool result handling', toolHandling),
    section('environment', environment),
    section('AGENTS.md / project context', agents),
    section('answer language', answerLanguage),
    section('MCP guide', [mcpLayer, rdkLayer].filter(Boolean).join('\n')),
    section('skills', skillsLayer),
    section('runtime capabilities', runtime),
    section('context window', contextWindow),
    section('tool guidance', contributions),
  ];
  const declarations = buildProviderToolDeclarations(offered, {
    contextWindowTokens: contextTokens,
  });
  const tools = declarations.map((tool) => section(tool.name, JSON.stringify(tool)));
  const toolsPayload = JSON.stringify(declarations);
  const systemTokens = estimateTokensForText(systemPrompt);
  const toolTokens = estimateTokensForText(toolsPayload);
  const userTokens = estimateTokensForText(userMessage);
  return {
    workspaceDir: options.workspaceDir,
    taskFlow: options.taskFlow,
    rdkDocsConnected,
    userMessage,
    sections: labeled,
    tools,
    declarations,
    systemTokens,
    stableTokens: estimateTokensForText(stablePrompt),
    dynamicTokens: estimateTokensForText(composed.dynamic),
    toolTokens,
    userTokens,
    requestTokens: systemTokens + toolTokens + userTokens,
    systemPrompt,
    stablePrompt,
  };
}
export function formatContextReport(report) {
  const lines = [];
  const task = report.taskFlow === undefined ? 'headless' : `taskFlow=${report.taskFlow}`;
  lines.push('Moss first-request context report');
  lines.push(`workspace: ${report.workspaceDir}`);
  lines.push(
    `scenario: fresh session, no device, ${task}, rdk-docs ${report.rdkDocsConnected ? 'connected' : 'off'}`
  );
  lines.push(`estimator: CJK/1.5 + other/4 (estimateTokensForText)`);
  lines.push('');
  lines.push('system prompt');
  const nameWidth = Math.max(28, ...report.sections.map((row) => row.name.length));
  for (const row of report.sections) {
    lines.push(
      `  ${row.name.padEnd(nameWidth)} ${String(row.tokens).padStart(6)}  (${row.chars} chars)`
    );
  }
  lines.push(`  ${'stable prefix'.padEnd(nameWidth)} ${String(report.stableTokens).padStart(6)}`);
  lines.push(`  ${'dynamic suffix'.padEnd(nameWidth)} ${String(report.dynamicTokens).padStart(6)}`);
  lines.push(`  ${'TOTAL system'.padEnd(nameWidth)} ${String(report.systemTokens).padStart(6)}`);
  lines.push('');
  lines.push('tools');
  const toolWidth = Math.max(28, ...report.tools.map((row) => row.name.length));
  for (const row of report.tools) {
    lines.push(
      `  ${row.name.padEnd(toolWidth)} ${String(row.tokens).padStart(6)}  (${row.chars} chars)`
    );
  }
  lines.push(`  ${'TOTAL tools'.padEnd(toolWidth)} ${String(report.toolTokens).padStart(6)}`);
  lines.push('');
  lines.push(
    `user message${''.padEnd(Math.max(0, nameWidth - 'user message'.length))} ${String(report.userTokens).padStart(6)}`
  );
  lines.push(`REQUEST TOTAL`.padEnd(nameWidth + 2) + String(report.requestTokens).padStart(6));
  return lines.join('\n');
}
