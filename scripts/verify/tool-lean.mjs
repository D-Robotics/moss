#!/usr/bin/env node
/**
 * D3 tool-surface slice probe.
 *
 * Deterministic: imports the compiled production modules (no model call) and
 * asserts that (a) the lean tier is really short (one sentence + "not for"
 * hint, <=120 chars each) and saves a large share of declaration chars, and
 * (b) the MOSS_HIDE_TOOLS experiment switch hides exactly the named tools and
 * reports unknown names. One real mock-mode CLI run checks the startup notice.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from './lib/proc.mjs';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = async (relative) => import(pathToFileURL(distResolve(root, relative)).href);
const { builtinTools } = await load('tools/builtin.js');
const { buildProviderToolDeclarations, toolDescriptionForModel } = await load(
  'core/tools/provider-tool-declarations.js'
);
const { toolVisibleForRun, hiddenToolNames, unknownHiddenToolNames } = await load(
  'core/agent/session-tool-offer.js'
);
const cli = path.join(root, 'dist/cli.js');
const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push(`PASS ${name}`);
  } catch (err) {
    checks.push(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

const leanTools = builtinTools.filter((tool) => tool.metadata?.leanDescription);

await check('lean descriptions stay concise and retain each tool’s required inputs', async () => {
  assert.ok(leanTools.length >= 30, `only ${String(leanTools.length)} lean descriptions`);
  const tooLong = leanTools
    .filter((tool) => String(tool.metadata.leanDescription).length > 120)
    .map((tool) => `${tool.name}=${String(tool.metadata.leanDescription).length}`);
  assert.deepEqual(tooLong, []);
  const concise = buildProviderToolDeclarations(leanTools, { contextWindowTokens: 131072 });
  const byName = new Map(concise.map((item) => [item.name, item]));
  for (const tool of leanTools) {
    const entry = byName.get(tool.name);
    assert.ok(entry?.description.trim(), tool.name);
    assert.deepEqual(entry.parameters.required ?? [], tool.inputSchema.required ?? [], tool.name);
  }
});

await check('the lean surface is substantially smaller than the full one', async () => {
  // Measure the surface a headless coding run really gets: device tools stay
  // registered but hidden without a device, so counting all of builtinTools
  // would attribute their descriptions to the lean surface.
  const offered = builtinTools.filter((tool) =>
    toolVisibleForRun(tool, {
      taskFlow: true,
      deviceConfigured: false,
      userQuestions: true,
    })
  );
  const wide = buildProviderToolDeclarations(offered, { contextWindowTokens: 200_000 });
  process.env.MOSS_LEAN_TOOLS = '0';
  const plain = buildProviderToolDeclarations(offered);
  for (const declarations of [plain, wide]) {
    for (const name of ['write_file', 'edit_file']) {
      assert.match(
        declarations.find((t) => t.name === name).description,
        /one apply_patch for related files/
      );
    }
    assert.match(
      declarations.find((t) => t.name === 'apply_patch').description,
      /related files.*independent changes separate/i
    );
  }
  process.env.MOSS_LEAN_TOOLS = '1';
  const lean = buildProviderToolDeclarations(offered);
  delete process.env.MOSS_LEAN_TOOLS;
  const chars = (declarations) =>
    declarations.reduce((sum, entry) => sum + entry.description.length, 0);
  const plainChars = chars(plain);
  const leanChars = chars(lean);
  assert.deepEqual(
    wide.map((t) => [t.name, t.parameters]),
    plain.map((t) => [t.name, t.parameters]),
    'short descriptions must not remove a single argument'
  );
  assert.equal(chars(wide), leanChars, 'large windows also use concise tool descriptions');
  assert.ok(
    JSON.stringify(wide).length < JSON.stringify(plain).length * 0.8,
    'reduce the total wire size with all parameters'
  );

  assert.ok(leanChars <= 4_000, `lean description chars ${String(leanChars)} > 4000`);
  assert.ok(
    leanChars <= plainChars * 0.5,
    `lean ${String(leanChars)} chars is not <= 50% of full ${String(plainChars)}`
  );
  const execTool = builtinTools.find((tool) => tool.name === 'exec');
  assert.equal(toolDescriptionForModel(execTool, true), execTool.metadata.leanDescription);
  assert.equal(toolDescriptionForModel(execTool, false), execTool.description);
});

await check(
  'coding declarations retain parameters without carrying duplicate guidance',
  async () => {
    const names = [
      'read_file',
      'edit_file',
      'write_file',
      'apply_patch',
      'run_tests',
      'list_directory',
      'exec',
      'search_code',
      'search_files',
    ];
    const selected = builtinTools.filter((t) => names.includes(t.name));
    const declarations = buildProviderToolDeclarations(selected, { contextWindowTokens: 131072 });
    assert.equal(declarations.length, names.length);
    for (const tool of selected) {
      const fields = declarations.find((d) => d.name === tool.name).parameters.properties;
      for (const key of Object.keys(tool.inputSchema.properties))
        assert.ok(Object.hasOwn(fields, key), tool.name + '.' + key);
    }
    const shell = declarations.find((tool) => tool.name === 'exec');
    assert.match(shell.description, /read_file/);
    assert.match(shell.description, /edit_file/);
    const bytes = Buffer.byteLength(JSON.stringify(declarations));
    assert.ok(bytes <= 3900, 'core declaration bytes ' + bytes);
  }
);
await check('MOSS_HIDE_TOOLS hides exactly the named tools', async () => {
  process.env.MOSS_HIDE_TOOLS = ' todo_write , multi_edit ';
  try {
    assert.deepEqual([...hiddenToolNames()], ['todo_write', 'multi_edit']);
    const offers = (name) => {
      const tool = builtinTools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} is registered`);
      return toolVisibleForRun(tool, { taskFlow: true });
    };
    assert.equal(offers('todo_write'), false);
    assert.equal(offers('multi_edit'), false);
    assert.equal(offers('write_file'), true);
    assert.equal(offers('exec'), true);
  } finally {
    delete process.env.MOSS_HIDE_TOOLS;
  }
  const todo = builtinTools.find((tool) => tool.name === 'todo_write');
  assert.ok(todo);
  assert.equal(
    toolVisibleForRun(todo, { taskFlow: true }),
    true,
    'without the switch the tool must stay visible'
  );
});

await check('unknown hidden names are reported instead of silently ignored', async () => {
  process.env.MOSS_HIDE_TOOLS = 'todo_write,not_a_tool';
  try {
    assert.deepEqual(
      unknownHiddenToolNames(
        builtinTools.map((tool) => tool.name),
        process.env
      ),
      ['not_a_tool']
    );
  } finally {
    delete process.env.MOSS_HIDE_TOOLS;
  }
});

await check('a real mock session announces the experiment on stderr', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-tool-lean-home-'));
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-tool-lean-workspace-'));
  try {
    const result = await captureProcess(process.execPath, [cli, '-p', 'say ok', '--mock'], {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        MOSS_NO_RDK_DOCS: '1',
        MOSS_NO_TUI: '1',
        MOSS_HIDE_TOOLS: 'todo_write,not_a_tool',
      },
      timeoutMs: 120_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /hides 1 tool\(s\) \(todo_write\)/);
    assert.match(result.stderr, /not registered tools and were ignored: not_a_tool/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

for (const line of checks) console.log(`[tool-lean] ${line}`);
const failed = checks.filter((line) => line.startsWith('FAIL'));
if (failed.length > 0) {
  console.error(`[tool-lean] ${failed.length}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`[tool-lean] ${checks.length} checks passed`);
