#!/usr/bin/env node
/**
 * B66 probe: a model window too small for the standard surface (Ollama's 4096
 * default) used to fail the first turn outright -- the ~4.3k-token lean tool
 * surface alone exceeded the window, so the gateway rejected every request with
 * a context-length error.
 *
 * No model call: the surface, the output budget, and the deterministic summary
 * bound are pure.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const { builtinTools } = await import(
  pathToFileURL(path.join(root, 'packages/tools/dist/builtin.js')).href
);
const {
  TINY_WINDOW_AUTO_CONTEXT_TOKENS,
  TINY_WINDOW_TOOL_NAMES,
  compactToolSchema,
  tinyWindowToolDescription,
  tinyWindowToolSchema,
  tinyWindowToolSurfaceEnabled,
  buildProviderToolDeclarations,
  shouldPruneToolSchemas,
} = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/tools/provider-tool-declarations.js')).href
);
const { resolveModelOutputBudget } = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/loop/output-limit.js')).href
);
const { getEffectiveContextWindowTokens } = await import(
  pathToFileURL(path.join(root, 'packages/context/dist/window-economics.js')).href
);
const { buildDeterministicCompactionSummary } = await import(
  pathToFileURL(path.join(root, 'packages/context/dist/deterministic-summary.js')).href
);

// Rebuilt projections and mutable session objects must yield identical budgets.
{
  const {
    createPromptEstimator,
    estimatePromptUnitsForContextWindow,
    estimateMessagesChars,
    estimateTokensForText,
  } = await import(pathToFileURL(path.join(root, 'packages/context/dist/tokens.js')).href);
  const scanned = [];
  const measure = createPromptEstimator((text) => {
    if (text) scanned.push(text);
    return estimateTokensForText(text);
  });
  const params = {
    messages: [
      {
        role: 'assistant',
        thinking: ['想法'],
        content: [{ type: 'tool_use', name: 'exec', input: { nested: { arg: 'foo' } } }],
      },
      { role: 'user', content: [{ type: 'tool_result', content: '原文' }] },
    ],
    systemPrompt: 'base',
    toolsChars: 5,
    charsPerTokenUnit: 4,
    includeThinking: true,
  };
  const check = () => {
    scanned.length = 0;
    const result = measure(params);
    assert.equal(result.units, estimatePromptUnitsForContextWindow(params));
    assert.equal(result.messageChars, estimateMessagesChars(params.messages, params));
  };
  check();
  params.messages = structuredClone(params.messages);
  params.messages.push({ role: 'user', content: 'next' });
  check();
  assert.deepEqual(scanned, ['next'], 'only appended text needs a fresh scan');
  params.messages[0].content[0].input.nested.arg = 'new and much longer';
  params.messages[0].thinking[0] = '重新';
  params.messages[1].content[0].content = 'abcd';
  check();
  assert.deepEqual(scanned, ['重新', 'abcd']);
  params.messages.splice(0, 2, { role: 'user', content: 'summary' });
  params.systemPrompt = 'new system';
  params.toolsChars = 20;
  params.charsPerTokenUnit = 1.25;
  params.effectiveContextWindowTokens = 44;
  params.includeThinking = false;
  check();
  params.messages.length = 0;
  check();
  params.messages.push({ role: 'user', content: 'summary' });
  check();
  assert.ok(scanned.includes('summary'), 'evicted text is not kept after compaction');
}

// A tool argument can be large. The character and token budgets measure
// exactly the same serialized object and must agree across output caps.
{
  const { estimatePromptUnitsForContextWindow, estimateTokensForText } = await import(
    pathToFileURL(path.join(root, 'packages/context/dist/tokens.js')).href
  );
  let serialized = 0;
  const args = {
    toJSON() {
      serialized++;
      return { x: 'abc' };
    },
  };
  const score = estimatePromptUnitsForContextWindow({
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'exec', input: args }],
        thinking: ['a', '调试'],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', content: '中文abc' },
          { type: 'image', filename: 'a.png' },
        ],
      },
      { role: 'user', content: '' },
    ],
    systemPrompt: 'hello',
    toolsChars: 5,
    charsPerTokenUnit: 4,
    includeThinking: true,
  });
  // tool call 8, thinking 3, result 3, image 1024, empty message 1, prompt 2, tools 2.
  assert.equal(score, 1043);
  assert.equal(serialized, 1, 'one argument encoding per budget estimate');
  assert.equal(estimateTokensForText('abcde'), 2);
  assert.equal(estimateTokensForText('aあ中한Ａ'), 4);
}

// A 4096 window reserves 682 output tokens, leaving 3414 prompt tokens.
const tinyBudget = getEffectiveContextWindowTokens(
  4096,
  resolveModelOutputBudget({
    modelId: 'unknown-model',
    contextTokens: 4096,
  }).initial
);
assert.ok(tinyBudget > 3000, `4096 window prompt budget ${tinyBudget} must leave room for tools`);
assert.equal(tinyWindowToolSurfaceEnabled({ effectiveContextTokens: tinyBudget }), true);
// 8192 keeps the standard surface (it fits: ~4.3k + 2048 output).
assert.equal(
  tinyWindowToolSurfaceEnabled({
    effectiveContextTokens: getEffectiveContextWindowTokens(8192, 2048),
  }),
  false
);
// Env override works both ways.
assert.equal(
  tinyWindowToolSurfaceEnabled({
    effectiveContextTokens: 200_000,
    env: { MOSS_TINY_WINDOW_TOOLS: '1' },
  }),
  true
);
assert.equal(
  tinyWindowToolSurfaceEnabled({
    effectiveContextTokens: 3_000,
    env: { MOSS_TINY_WINDOW_TOOLS: '0' },
  }),
  false
);
assert.ok(TINY_WINDOW_AUTO_CONTEXT_TOKENS <= 6_000);

// The surface is small enough to leave the window room for a real turn.
const declared = [...TINY_WINDOW_TOOL_NAMES];
assert.ok(declared.length <= 5, `tiny surface must stay minimal, got ${declared.length}`);
const names = new Set(
  (typeof builtinTools === 'function' ? builtinTools({ workspaceDir: root }) : builtinTools).map(
    (tool) => tool.name
  )
);
for (const name of declared)
  assert.ok(names.has(name), `tiny surface names an unknown tool: ${name}`);

// Output budget follows the window: a sixth under 6k, a quarter above it.
assert.equal(
  resolveModelOutputBudget({ modelId: 'unknown-model', contextTokens: 4096 }).initial,
  682
);
assert.equal(
  resolveModelOutputBudget({ modelId: 'unknown-model', contextTokens: 8192 }).initial,
  2048
);
assert.equal(
  resolveModelOutputBudget({ modelId: 'unknown-model', contextTokens: 32000 }).initial,
  8000
);

// A tiny-window compaction summary is bounded to a slice of the window.
const messages = Array.from({ length: 30 }, (_, index) => ({
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: `${'x'.repeat(300)} turn ${index}`,
}));
const bounded = buildDeterministicCompactionSummary(messages, 'tiny window', { maxChars: 2456 });
assert.ok(
  bounded.length <= 2456,
  `deterministic summary ${bounded.length} exceeds its window budget`
);

// ── Prompt-level: a run that will not offer sub-agent tools must not advertise
// them. The run-level wiring (tiny window -> omitSubagentExperts) is proven by
// the 4096-window end-to-end probe recorded in the backlog. ───────────────────
const { MossAgent } = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/agent/moss-agent.js')).href
);
const { InMemorySessionStore } = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/session/session.js')).href
);
const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-prompt-'));
const promptAgent = new MossAgent({
  workspaceDir,
  llmProvider: {
    id: 'scripted',
    displayName: 'scripted (offline)',
    capabilities: { streaming: true },
    async complete() {
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
    },
    async stream(_options, onEvent) {
      onEvent({ type: 'message_start' });
      onEvent({ type: 'message_delta', stopReason: 'end_turn' });
      onEvent({ type: 'message_stop' });
    },
  },
  sessionStore: new InMemorySessionStore(),
  baseSystemPrompt: 'You are an offline probe agent.',
  domainPrompt: false,
  contextTokens: 4096,
});
let fullPrompt;
let trimmedPrompt;
let compactPrompt;
try {
  fullPrompt = promptAgent.buildSystemPrompt({});
  assert.ok(!fullPrompt.includes('evidence.jsonl'));
  const runtime = path.join(workspaceDir, '.moss');
  await fs.mkdir(runtime, { recursive: true });
  const record = path.join(runtime, 'evidence.jsonl');
  await fs.writeFile(record, '{"private":"sentinel-value"}\n');
  const recorded = promptAgent.buildSystemPrompt({});
  assert.ok(recorded.includes('evidence.jsonl'));
  assert.ok(!recorded.includes('sentinel-value'));
  await fs.unlink(record);
  assert.ok(!promptAgent.buildSystemPrompt({}).includes('evidence.jsonl'));
  trimmedPrompt = promptAgent.buildSystemPrompt({ omitSubagentExperts: true });
  compactPrompt = promptAgent.buildSystemPrompt({
    omitSubagentExperts: true,
    compactGuidance: true,
  });
} finally {
  await promptAgent.close();
  await fs.rm(workspaceDir, { recursive: true, force: true });
}
assert.ok(
  fullPrompt.includes('Available sub-agent experts'),
  'the standard prompt keeps the catalog'
);
assert.ok(
  !trimmedPrompt.includes('Available sub-agent experts'),
  'a run without sub-agent tools must not advertise them'
);
assert.ok(
  fullPrompt.length - trimmedPrompt.length > 400,
  `dropping the catalog must free real prompt budget, freed ${fullPrompt.length - trimmedPrompt.length}`
);
assert.ok(
  compactPrompt.includes('## Small-context mode'),
  'a small-context run gets the terse guidance section'
);
assert.ok(
  !compactPrompt.includes('## Tool Result Handling'),
  'the small-context prompt folds the tool-result section into the terse guidance'
);
// The regular profile has also shrunk. Bound both independently so that
// making it shorter cannot trigger a regression in the tiny profile.
assert.ok(fullPrompt.length <= 2150, `standard prompt grew to ${fullPrompt.length} chars`);
assert.ok(compactPrompt.length <= 1150, `compact prompt grew to ${compactPrompt.length} chars`);
assert.ok(
  compactPrompt.length < trimmedPrompt.length,
  'compact guidance must save additional space'
);

// ── Tool declarations: every name on the tiny surface has a terse description. ──
let tinyDescriptionChars = 0;
for (const name of TINY_WINDOW_TOOL_NAMES) {
  const text = tinyWindowToolDescription(name, 'x'.repeat(900));
  assert.notEqual(text, 'x'.repeat(900), `${name} must have a tiny-window description`);
  assert.ok(text.length <= 130, `${name} description is ${text.length} chars, expected <= 130`);
  tinyDescriptionChars += text.length;
}
assert.ok(
  tinyDescriptionChars < 500,
  `the whole tiny-surface prose must stay small, got ${tinyDescriptionChars} chars`
);
assert.equal(
  tinyWindowToolDescription('create_subagent', 'full text'),
  'full text',
  'tools outside the tiny surface keep their own description'
);

// ── Wire schemas: tiny windows keep the parameters a one-step run needs. ──────
const execTool = builtinTools.find((tool) => tool.name === 'exec');
const editTool = builtinTools.find((tool) => tool.name === 'edit_file');
const tinyExecSchema = tinyWindowToolSchema('exec', execTool.inputSchema);
const tinyEditSchema = tinyWindowToolSchema('edit_file', editTool.inputSchema);
assert.deepEqual(Object.keys(tinyExecSchema.properties), ['command', 'timeout_ms']);
assert.deepEqual(Object.keys(tinyEditSchema.properties), [
  'path',
  'old_string',
  'new_string',
  'replace_all',
]);
assert.deepEqual(tinyExecSchema.required, ['command']);
// Probe the actual provider request, including the early tiny tool projection.
// The provider only proposes fields it can see. No network or shell is used.
for (const contextTokens of [4096, 32000, 65536]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-required-'));
  const declarations = [];
  const approvals = [];
  const executed = [];
  const required = ['command', 'effect', 'customMode'];
  const properties = {
    ...execTool.inputSchema.properties,
    effect: { type: 'string', enum: ['inspect', 'change'] },
    customMode: { type: 'boolean' },
    optionalFlag: { type: 'boolean' },
  };
  const input = { command: 'node --version', effect: 'inspect', customMode: true };
  const agent = new MossAgent({
    contextTokens,
    workspaceDir: directory,
    sessionStore: new InMemorySessionStore(),
    baseSystemPrompt: 'Offline.',
    domainPrompt: false,
    maxLLMRetries: 0,
    hooks: {
      onBeforeToolExec(request) {
        approvals.push(request.input);
        return { approved: true };
      },
    },
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete(request) {
        const schema = request.tools.find((t) => t.name === 'exec')?.input_schema;
        declarations.push(schema);
        if (
          declarations.length === 1 &&
          required.every(
            (key) => schema?.required.includes(key) && Object.hasOwn(schema.properties, key)
          )
        )
          return {
            stopReason: 'tool_use',
            content: [{ type: 'tool_use', id: 'first', name: 'exec', input }],
          };
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      },
    },
    requireExecutionAdapter: true,
    executionAdapter: {
      target: 'fixture',
      async execute(spec) {
        executed.push(spec.command);
        return { exitCode: 0, stdout: 'version', stderr: '', timedOut: false };
      },
    },
  });
  agent.tools.register({ ...execTool, inputSchema: { type: 'object', properties, required } });
  try {
    const run = await agent.chat('fixture', 'Check the runtime version', { maxTurns: 3 });
    assert.deepEqual(declarations[0]?.required, required, String(contextTokens));
    assert.deepEqual(declarations[0].properties.effect.enum, ['inspect', 'change']);
    assert.equal(declarations[0].properties.customMode.type, 'boolean');
    if (contextTokens <= 32000) assert.equal(declarations[0].properties.optionalFlag, undefined);
    assert.deepEqual(approvals, [input]);
    assert.deepEqual(executed, [input.command]);
    assert.deepEqual(
      run.toolResults.map((row) => row.receipt.status),
      ['succeeded']
    );
    assert.equal(declarations.length, 2);
    console.log(
      '[tiny-window-surface] first approved proposal includes required fields',
      contextTokens
    );
  } finally {
    await agent.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}
const prunedChars = JSON.stringify(tinyExecSchema).length + JSON.stringify(tinyEditSchema).length;
const fullChars =
  JSON.stringify(execTool.inputSchema).length + JSON.stringify(editTool.inputSchema).length;
assert.ok(
  fullChars - prunedChars > 1_000,
  `pruning must free real schema bytes, freed ${fullChars - prunedChars}`
);
assert.equal(
  tinyWindowToolSchema('read_file', execTool.inputSchema),
  execTool.inputSchema,
  'tools without a tiny schema keep their own'
);

// Check the actual request after output reservation. Each fixture proposes
// changes to one file only. Declining the first must not decide the second.
{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-batch-offer-'));
  const read = builtinTools.find((t) => t.name === 'read_file');
  const alias = builtinTools.find((t) => t.name === 'multi_edit');
  const write = builtinTools.find((t) => t.name === 'write_file');
  const patch = builtinTools.find((t) => t.name === 'apply_patch');
  const counts = [4, 2];
  const requests = [];
  const changes = counts.map((size, i) =>
    Array.from({ length: size }, (_, j) => ({
      path: i ? 'test.txt' : 'program.txt',
      old_string: 'original-' + j,
      new_string: 'updated-' + j,
    }))
  );
  const paths = changes.map((items) => path.join(dir, items[0].path));
  const initial = changes.map((items) => items.map((e) => e.old_string).join('\n') + '\n');
  try {
    for (const [i, file] of paths.entries()) await fs.writeFile(file, initial[i]);
    const fixture = { workspaceDir: dir, sessionKey: 'edit-validation', fileReadScope: {} };
    const [first, second] = changes[0];
    await read.execute({ path: first.path }, fixture);
    for (const invalid of [
      { path: second.path, old_string: second.old_string },
      { ...second, new_string: null },
      { ...second, replace_all: 'true' },
    ]) {
      const rejected = await editTool.prepareFileChanges({ edits: [first, invalid] }, fixture);
      assert.equal(
        typeof rejected,
        'string',
        'missing or invalid replacement must not produce a deletion preview'
      );
      assert.match(rejected, /edits\[1\]/);
    }
    assert.ok(
      Array.isArray(
        await editTool.prepareFileChanges({ edits: [{ ...first, new_string: '' }] }, fixture)
      )
    );
    assert.equal(await fs.readFile(paths[0], 'utf8'), initial[0]);
    for (const [contextTokens, index, maxOutputTokens] of [
      [6000, -1],
      [32000, -1],
      [65536, -1],
      [65536, 0, 8192],
      [65536, 1, 8192],
      [131072, -1],
    ]) {
      const sessionKey = 'preview-' + contextTokens + '-' + index;
      const fileReadScope = {};
      const edits = changes[index];
      const ctx = { workspaceDir: dir, sessionKey, fileReadScope };
      if (edits) await read.execute({ path: edits[0].path }, ctx);
      let wire;
      const agent = new MossAgent({
        ...ctx,
        contextTokens,
        domainPrompt: false,
        baseSystemPrompt: 'Offline editor probe.',
        sessionStore: new InMemorySessionStore(),
        maxLLMRetries: 0,
        hooks: {
          onBeforeToolExec(req) {
            requests.push(req);
            return { approved: false, denialClass: 'user', reason: 'Do not write the fixture.' };
          },
        },
        llmProvider: {
          id: 'offline',
          displayName: 'offline',
          capabilities: { streaming: false },
          async complete(req) {
            wire = req;
            if (
              edits &&
              req.tools.find((t) => t.name === 'edit_file')?.input_schema.properties.edits
            )
              return {
                stopReason: 'tool_use',
                content: [{ type: 'tool_use', id: 'batch', name: 'edit_file', input: { edits } }],
              };
            return { stopReason: 'end_turn', content: [{ type: 'text', text: 'No changes.' }] };
          },
        },
      });
      for (const tool of [read, editTool, alias, write, patch]) agent.tools.register(tool);
      try {
        const run = await agent.chat(sessionKey, 'Review proposed changes.', {
          maxTurns: 2,
          maxOutputTokens,
        });
        const declaration = wire.tools.find((t) => t.name === 'edit_file');
        const writer = wire.tools.find((t) => t.name === 'write_file');
        const patcher = wire.tools.find((t) => t.name === 'apply_patch');
        assert.equal(!!patcher, contextTokens !== 6000);
        if (patcher) {
          assert.match(patcher.description, /one .*related files/i);
          assert.match(patcher.input_schema.properties.patch.description, /\*\*\* Begin Patch/);
          assert.match(declaration.description, /apply_patch/);
          assert.match(writer.description, /apply_patch/);
          assert.doesNotMatch(patcher.description, /prefer edit_file/i);
          assert.match(writer.description, /one (?:whole |complete )?file/i);
        } else {
          assert.doesNotMatch(
            writer.description + declaration.description,
            /apply_patch|edits\[\]/
          );
        }
        const fields = declaration.input_schema.properties;
        const usable = getEffectiveContextWindowTokens(contextTokens, wire.maxTokens);
        if (maxOutputTokens) assert.equal(wire.maxTokens, maxOutputTokens);
        if (contextTokens === 65536) assert.equal(usable, maxOutputTokens ? 57344 : 49152);
        console.log('[tiny-window-surface] editor wire', {
          contextTokens,
          output: wire.maxTokens,
          usable,
          batch: !!fields.edits,
        });
        assert.ok(!wire.tools.some((t) => t.name === 'multi_edit'));
        for (const field of Object.keys(tinyEditSchema.properties)) assert.ok(fields[field], field);
        assert.equal(
          Boolean(fields.edits),
          contextTokens !== 6000,
          'batch field at ' + contextTokens + ' usable ' + usable
        );
        assert.equal(declaration.description.includes('edits[]'), !!fields.edits);
        assert.ok(wire.maxTokens > 0 && usable < contextTokens);
        if (contextTokens === 65536) assert.ok(usable <= 64000);
        if (!edits) continue;
        assert.deepEqual(fields.edits.items.required, ['path', 'old_string', 'new_string']);
        assert.deepEqual(
          run.toolResults.map((r) => [r.receipt.status, r.receipt.dispatched]),
          [['denied', false]]
        );
        const proposal = requests.at(-1);
        assert.equal(requests.length, index + 1);
        assert.deepEqual(proposal.input.edits, edits);
        assert.equal(proposal.fileChanges.length, 1);
        assert.equal(proposal.fileChanges[0].path, edits[0].path);
        for (const e of edits) assert.ok(proposal.fileChanges[0].diff.includes(e.new_string));
        assert.deepEqual(
          await editTool.prepareFileChanges({ edits: edits.toReversed() }, ctx),
          proposal.fileChanges
        );
        const legacy = edits.map(({ path, old_string, new_string }) => ({
          file_path: path,
          old_str: old_string,
          new_str: new_string,
        }));
        assert.deepEqual(
          await alias.prepareFileChanges({ edits: legacy }, ctx),
          proposal.fileChanges
        );
        assert.deepEqual(
          await editTool.prepareFileChanges(
            {
              path: edits[0].path,
              edits: edits.map(({ old_string, new_string }) => ({ old_string, new_string })),
            },
            ctx
          ),
          proposal.fileChanges
        );
        assert.deepEqual(
          await editTool.prepareFileChanges({ edits: [edits[0]] }, ctx),
          await editTool.prepareFileChanges(edits[0], ctx)
        );
        assert.equal(await fs.readFile(paths[index], 'utf8'), initial[index]);
      } finally {
        await agent.close();
      }
    }
    assert.deepEqual(
      requests.map((r) => r.input.edits.length),
      counts
    );
    console.log(
      '[tiny-window-surface] two independently declined 4+2 edit proposals, zero dispatches'
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ── Lean windows keep native edits[] while pruning optional execution modes. ────
assert.equal(compactToolSchema('read_file', execTool.inputSchema), execTool.inputSchema);
assert.equal(shouldPruneToolSchemas({ contextWindowTokens: 32_000, env: {} }), true);
assert.equal(shouldPruneToolSchemas({ contextWindowTokens: 200_000, env: {} }), false);
const leanDeclarations = buildProviderToolDeclarations([execTool, editTool], {
  contextWindowTokens: 32_000,
});
const wideDeclarations = buildProviderToolDeclarations([execTool, editTool], {
  contextWindowTokens: 200_000,
});
const propsOf = (declarations, name) =>
  Object.keys(declarations.find((declaration) => declaration.name === name).parameters.properties)
    .length;
assert.equal(propsOf(leanDeclarations, 'exec'), 2, 'a lean window sends only command+timeout_ms');
assert.equal(
  propsOf(leanDeclarations, 'edit_file'),
  5,
  'a lean window offers the advertised batch'
);
assert.deepEqual(
  leanDeclarations.find((t) => t.name === 'edit_file').parameters.properties.edits,
  wideDeclarations.find((t) => t.name === 'edit_file').parameters.properties.edits
);
const [tinyDeclaration] = buildProviderToolDeclarations([editTool], { contextWindowTokens: 6000 });
assert.equal(tinyDeclaration.parameters.properties.edits, undefined);
assert.doesNotMatch(tinyDeclaration.description, /edits\[\]/);
assert.equal(propsOf(wideDeclarations, 'exec'), 7, 'a wide window keeps the full exec schema');
assert.equal(propsOf(wideDeclarations, 'edit_file'), 5);

// ── Tool results: a tiny window must not accept a result sized for a big one. ──
const { tinyWindowToolResultTokens } = await import(
  pathToFileURL(path.join(root, 'packages/context/dist/window-economics.js')).href
);
const { truncateToolOutput } = await import(
  pathToFileURL(path.join(root, 'packages/context/dist/tool-output-truncate.js')).href
);
// The run passes the effective prompt budget (3414 = 4096 - 682 output), so the
// cap it actually applies is 341; 409 is only what the raw window would give.
assert.equal(tinyWindowToolResultTokens(4096), 409);
assert.equal(tinyWindowToolResultTokens(tinyBudget), 341);
assert.equal(tinyWindowToolResultTokens(8000), undefined);
assert.equal(tinyWindowToolResultTokens(32000), undefined);
const bigOutput = 'x'.repeat(6000);
const tinyCapped = truncateToolOutput('exec', bigOutput, { contextWindowTokens: 4096 });
const wideKept = truncateToolOutput('exec', bigOutput, { contextWindowTokens: 32000 });
assert.ok(
  tinyCapped.length < 2200,
  `a 4096 window must cap a 6000-char result, got ${tinyCapped.length} chars`
);
assert.ok(tinyCapped.includes('tokens truncated'), 'the capped result must say what was dropped');
assert.equal(wideKept, bigOutput, 'a 32k window keeps the tool budget it had before');

console.log(
  `[tiny-window-surface] ok: 4096 window -> ${tinyBudget} prompt tokens / 682 output, ` +
    `${declared.length} core tools (${declared.join(', ')}), summary bounded to 2456 chars; ` +
    `sub-agent catalog freed ${fullPrompt.length - trimmedPrompt.length} prompt chars when the surface excludes it; ` +
    `tool results capped to ${tinyWindowToolResultTokens(4096)} tokens at 4096, unchanged at 32k; ` +
    `small-context guidance frees ${fullPrompt.length - compactPrompt.length} chars, ` +
    `tiny tool prose totals ${tinyDescriptionChars} chars for ${TINY_WINDOW_TOOL_NAMES.size} tools, ` +
    `schemas pruned by ${fullChars - prunedChars} chars; lean windows send exec ${propsOf(leanDeclarations, 'exec')} / edit_file ${propsOf(leanDeclarations, 'edit_file')} properties (wide: ${propsOf(wideDeclarations, 'exec')} / ${propsOf(wideDeclarations, 'edit_file')})`
);
