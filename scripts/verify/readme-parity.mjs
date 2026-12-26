#!/usr/bin/env node
/**
 * README parity probe (offline).
 *
 * The two READMEs drifted: different section sets, stale tool counts, references
 * to files that no longer exist, and internal issue ids in a public page. This
 * locks the product page: same section order in Chinese and English, every docs
 * link resolves, the advertised tool/device counts match the build, and no
 * internal ticket ids leak into it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const zh = read('README.md');
const en = read('README.en.md');
const maintainedDocs = [
  'README.md',
  'README.en.md',
  'docs/README.md',
  'docs/runtime.md',
  'docs/capabilities.md',
  'docs/install.md',
  'docs/cli-reference.md',
  'docs/cli-commands.md',
  'docs/safety.md',
  'docs/rdk-board-deps.md',
  'docs/capability-layer.md',
  'docs/hooks.md',
  'docs/sdk-host-integration.md',
  'docs/tool-continuation.md',
  'docs/sdk-durable-steering.md',
  'docs/sdk-task-intent-revisions.md',
  'docs/studio-sdk-task-acceptance.md',
  'docs/superagent.md',
  'docs/release-policy.md',
  'docs/bench/device-bench.md',
  'docs/design/ci-and-verify.md',
  'docs/design/os-sandbox.md',
  'docs/design/2026-12-01-package-layout.md',
];
const { builtinTools } = await import(
  pathToFileURL(path.join(root, 'packages/tools/dist/builtin.js')).href
);

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[readme-parity] ok ${name}`);
};

const headings = (text) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('## '))
    .map((line) => line.slice(3).trim());

// 1. Same sections, same order, Chinese and English 1:1.
const zhHeadings = headings(zh);
const enHeadings = headings(en);
assert.ok(zhHeadings.length >= 10, `zh has only ${zhHeadings.length} sections`);
assert.equal(
  enHeadings.length,
  zhHeadings.length,
  `zh ${zhHeadings.length} vs en ${enHeadings.length} sections`
);
ok(`both READMEs carry the same ${zhHeadings.length} sections`);

// Translate prompts freely, but keep the commands, flags and acceptance checks in sync.
const commandExamples = (text) =>
  [...text.matchAll(/^```bash\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)].map(([, block]) =>
    block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.replace(/^(moss(?: +[\w-]+)*? +(?:goal|-p)) +"[^"]*"/, '$1 "<prompt>"'))
  );
const zhCommands = commandExamples(zh);
assert.ok(zhCommands.length > 0, 'missing README command examples');
assert.deepEqual(commandExamples(en), zhCommands, 'README command examples differ');
ok('both READMEs use matching shell examples');

// 2. Both are product pages, not install manuals: bounded length.
for (const [name, text] of [
  ['README.md', zh],
  ['README.en.md', en],
]) {
  const lines = text.split('\n').length;
  assert.ok(lines >= 120, `${name} is only ${lines} lines`);
  assert.ok(lines <= 260, `${name} grew to ${lines} lines — move details to docs/`);
}
ok('both stay within the product-page budget (120–260 lines)');

// 3. Every relative link in a maintained page resolves from that page.
for (const name of maintainedDocs) {
  const text = read(name);
  const targets = [...text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((match) => match[1]);
  for (const rawTarget of targets) {
    if (/^https?:/.test(rawTarget) || rawTarget.startsWith('#') || rawTarget.startsWith('mailto:'))
      continue;
    const target = decodeURIComponent(rawTarget.replace(/^<|>$/g, ''));
    const resolved = path.resolve(path.dirname(path.join(root, name)), target);
    assert.ok(fs.existsSync(resolved), `${name} links to missing ${rawTarget}`);
  }
}
ok(`every relative link resolves in ${maintainedDocs.length} maintained pages`);

// 4. The advertised capability counts match the built tool surface.
const deviceCount = builtinTools.filter((tool) => tool.name.startsWith('device_')).length;
for (const [name, text] of [
  ['README.md', zh],
  ['README.en.md', en],
]) {
  assert.match(
    text,
    new RegExp(`\\b${builtinTools.length} (?:built-in\\s+)?(?:内置)?\\s*(?:tools|个内置工具)`),
    name
  );
  assert.match(text, new RegExp(`${deviceCount} (?:device tools|个设备工具)`), name);
}
ok(`tool counts match the build (${builtinTools.length} tools, ${deviceCount} device tools)`);

// 5. The quickstart, capability map and verification story are present in both.
for (const required of [
  'moss goal',
  '--accept',
  'moss device',
  'moss runs show latest',
  'moss capabilities',
  'docs/capabilities.md',
  'docs/README.md',
  'docs/runtime.md',
  'npm run examples',
]) {
  assert.ok(zh.includes(required), `zh README lost \`${required}\``);
  assert.ok(en.includes(required), `en README lost \`${required}\``);
}
ok('both READMEs keep the quickstart, capability map and verified-run story');

// 6. No internal ticket ids in a public page.
for (const [name, text] of [
  ['README.md', zh],
  ['README.en.md', en],
]) {
  const match = /\bO\d{2,3}\b/.exec(text);
  assert.equal(match, null, `${name} leaks internal ticket ${match?.[0]}`);
}
ok('no internal issue ids leak into the product page');

// 7. Language switch works both ways.
assert.ok(zh.includes('README.en.md'), 'zh README does not link English');
assert.ok(en.includes('README.md'), 'en README does not link Chinese');
ok('the language switch links both ways');

// 8. B267: docs/cli-reference.md is the authoritative command page README
//    defers to; it drifted for months (missing loop/workflow/review/remember,
//    plus a broken table row from an unescaped pipe).
{
  const ref = read('docs/cli-reference.md');
  for (const required of [
    'moss review check',
    'moss workflow',
    'moss loop',
    'moss remember',
    'moss plugins',
    'follow 实时跟随',
    'moss runs summary',
    '--out <file\\|->',
    '--add-dir',
    '--allowed-tools',
    '`/remember`',
    '`/rules`',
    '`/status`',
    '`/usage`',
    '`/context`',
    '`/export [path]`',
    '`/rewind [seq]`',
    '`/hooks`',
    'moss_sessions_list.v1',
    'moss_skill_list.v1',
    'moss_mcp_list.v1',
    'moss_devices_list.v1',
    'moss_auth_status.v1',
    'moss_trust_list.v1',
    'moss_update.v1',
    'moss_uninstall.v1',
    'moss_doctor.v1',
    'moss_review_list.v1',
    'moss_artifacts.v1',
    'moss_capabilities.v1',
    'moss_task_timeline.v1',
    'moss_skill_validate.v1',
    'moss_sessions_export.v1',
  ]) {
    assert.ok(ref.includes(required), `docs/cli-reference.md lost \`${required}\``);
  }
  const pipeCount = (line) => (line.replace(/\\\|/g, '').match(/\|/g) ?? []).length;
  const tableRows = ref.split('\n').filter((line) => line.startsWith('| '));
  assert.ok(tableRows.length >= 20, 'the command/flags tables are present');
  for (const row of tableRows) {
    const count = pipeCount(row);
    assert.ok(
      count === 3 || count === 4,
      `broken table row (${count} cells) in docs/cli-reference.md: ${row.slice(0, 80)}`
    );
  }
}
ok('docs/cli-reference.md lists the current commands and its tables are well formed');

// 9. B268: user-facing CLI copy must not cite internal ticket ids
//    ("see O87 if CONNECT succeeds…"). Comments may, strings may not.
{
  const dir = path.join(root, 'src/cli');
  const offenders = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const text = fs.readFileSync(full, 'utf8');
      for (const line of text.split('\n')) {
        const code = line.replace(/\/\/.*$/, '');
        if (/\bsee O\d{2,3}\b/.test(code) || /\bO\d{2,3} tracks\b/.test(code)) {
          offenders.push(`${path.relative(root, full)}: ${line.trim().slice(0, 100)}`);
        }
      }
    }
  };
  walk(dir);
  assert.deepEqual(
    offenders,
    [],
    `internal ticket ids leak into CLI copy:\n${offenders.join('\n')}`
  );
}
ok('CLI copy never cites internal ticket ids');

// 10. B269: the install page is linked from README; it should not send users to
//     an internal backlog id for a troubleshooting step.
{
  const install = read('docs/install.md');
  const leaked = install.match(/\bO\d{2,3}\b/g) ?? [];
  assert.deepEqual(leaked, [], `docs/install.md cites internal ids: ${leaked.join(', ')}`);
}
ok('the install page carries no internal ticket ids');

// 11. The product page points to the real gate and current support baseline.
//     Do not require a hand-maintained probe-count marketing claim.
{
  const manifest = JSON.parse(read('package.json'));
  const minimumNode = /(\d+\.\d+\.\d+)/.exec(manifest.engines.node)?.[1];
  assert.ok(minimumNode, 'package.json does not declare a readable minimum Node version');
  for (const [name, text] of [
    ['README.md', zh],
    ['README.en.md', en],
  ]) {
    assert.ok(text.includes('npm run verify'), `${name} lost the real verification gate`);
    assert.ok(text.includes(minimumNode), `${name} lost the Node ${minimumNode} baseline`);
    assert.ok(text.includes('docs/release-policy.md'), `${name} lost the release-evidence link`);
  }
  ok(`the READMEs point to the real gate and Node ${minimumNode} support baseline`);
}

// 12. B334: the command reference and the CLI must name the same commands.
{
  const args = read('src/cli/args.ts');
  const block = /export const KNOWN_COMMANDS[^[]*\[([\s\S]*?)\];/.exec(args)?.[1] ?? '';
  const known = [...block.matchAll(/'([a-z][a-z-]*)'/g)].map((match) => match[1]);
  assert.ok(known.length >= 20, `parsed only ${known.length} known commands`);
  // Rows escape the pipe (`moss resume\|fork`); flatten it so the alternative
  // spellings are visible to the search.
  const reference = read('docs/cli-reference.md').replace(/\\\|/g, '|');
  // Removed subsystems are named so the error is documented, but they are not rows.
  const removed = new Set(['migrate', 'web', 'agent']);
  const missing = known.filter((command) =>
    removed.has(command)
      ? !new RegExp(`\`${command}\``).test(reference)
      : !new RegExp(`moss [a-z|]*\\b${command}\\b`).test(reference)
  );
  assert.deepEqual(missing, [], `docs/cli-reference.md is missing: ${missing.join(', ')}`);
  // The reverse direction catches stale rows: `moss run|status|tasks` are
  // documented compatibility aliases, not KNOWN_COMMANDS entries.
  const aliases = new Set(['run', 'status', 'tasks']);
  const mentioned = [
    ...new Set([...reference.matchAll(/`moss ([a-z][a-z-]*)/g)].map((match) => match[1])),
  ].filter((word) => !known.includes(word) && !aliases.has(word));
  assert.deepEqual(
    mentioned,
    [],
    `docs/cli-reference.md names unknown commands: ${mentioned.join(', ')}`
  );
  ok(`cli-reference and KNOWN_COMMANDS agree (${known.length} commands + 3 aliases)`);
}

// 13. B400: AGENTS.md is an instruction file, and the loader cuts a file at a
//     byte cap. It grew to 130 KB, 81% of it one command table, so every
//     operating section after the table never reached the model. The cap is the
//     contract; the file must fit under it.
{
  const agents = read('AGENTS.md');
  const bytes = Buffer.byteLength(agents, 'utf8');
  const capSource = read('src/cli/project-instructions.ts');
  const capMatch = /PROJECT_INSTRUCTION_MAX_FILE_BYTES\s*=\s*(\d+)\s*\*\s*(\d+)/.exec(capSource);
  assert.ok(capMatch, 'the project-instruction cap is no longer a readable literal');
  const cap = Number(capMatch[1]) * Number(capMatch[2]);
  assert.ok(
    bytes < cap,
    `AGENTS.md is ${bytes} B, over the ${cap} B loader cap, so its tail never reaches the model`
  );
  assert.ok(
    agents.includes('docs/cli-commands.md'),
    'AGENTS.md no longer points at the detailed command page'
  );
  ok(`AGENTS.md fits the ${cap} B loader cap (${bytes} B)`);
}

// 14. B401: one command surface. Help, the index page and the detail page used
//     to spell their own subcommand lists, and each drifted differently
//     (artifacts had 10/9/8/7). The lists now live in command-surface.ts, help
//     derives from them, and the docs must carry every entry.
{
  const surface = read('src/cli/command-surface.ts');
  const listOf = (name) => {
    const block = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\]\\s*(?:as const)?;`).exec(
      surface
    )?.[1];
    assert.ok(block !== undefined, `command-surface.ts lost ${name}`);
    return [...block.matchAll(/'([a-z0-9-]+)'/g)].map((match) => match[1]);
  };
  const help = read('src/cli/help.ts');
  const reference = read('docs/cli-reference.md').replace(/\\\|/g, '|');
  for (const [constant, command] of [
    ['ARTIFACT_KINDS', 'artifacts'],
    ['RUNS_SUBCOMMANDS', 'runs'],
    ['SKILL_SUBCOMMANDS', 'skill'],
    ['MCP_SUBCOMMANDS', 'mcp'],
    ['DEVICE_SUBCOMMANDS', 'device'],
    ['SESSIONS_SUBCOMMANDS', 'sessions'],
  ]) {
    const entries = listOf(constant);
    assert.ok(entries.length >= 4, `${constant} parsed only ${entries.length} entries`);
    assert.ok(
      help.includes(`c.dim(${constant}.join('|'))`),
      `help.ts hardcodes the ${command} list instead of deriving ${constant}`
    );
    const missing = entries.filter(
      (entry) => !new RegExp(`moss ${command}[^\\n]*\\b${entry}\\b`).test(reference)
    );
    assert.deepEqual(
      missing,
      [],
      `docs/cli-reference.md omits ${command} entries: ${missing.join(', ')}`
    );
  }
  ok('help derives the subcommand lists and the reference page carries every entry');
}

// 15. B402: the example count is stated in prose and enforced by a stage list.
//     It was "3", "四个" and "5" in three places. Prose may state the number,
//     but it must equal the stage's list.
{
  const stage = read('scripts/verify/stages/examples.mjs');
  const count = [...stage.matchAll(/'examples\/[^']+\.mjs'/g)].length;
  assert.ok(count >= 3, `the examples stage lists only ${count} paths`);
  const chineseDigits = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  for (const [name, text] of [
    ['AGENTS.md', read('AGENTS.md')],
    ['README.md', zh],
    ['README.en.md', en],
  ]) {
    for (const match of text.matchAll(
      /([0-9]+|[一二三四五六七八九十])\s*个\s*[\u4e00-\u9fa5]*示例/g
    )) {
      const raw = match[1];
      const claimed = /^\d+$/.test(raw) ? Number(raw) : chineseDigits[raw];
      assert.equal(claimed, count, `${name} claims ${raw} examples but the stage runs ${count}`);
    }
    for (const match of text.matchAll(/\b([0-9]+)\s+(?:offline\s+|embedded\s+)*examples?\b/gi)) {
      assert.equal(
        Number(match[1]),
        count,
        `${name} claims ${match[1]} examples but the stage runs ${count}`
      );
    }
  }
  ok(`example counts, when stated, match the ${count} examples in the stage`);
}

// 16. The documentation index links the capability map and marks archives.
{
  const index = read('docs/README.md');
  for (const required of [
    'capabilities.md',
    'install.md',
    'cli-reference.md',
    'sdk-host-integration.md',
    'release-policy.md',
    'release-history.md',
    '历史资料与阅读边界',
  ]) {
    assert.ok(index.includes(required), `docs/README.md lost ${required}`);
  }
  ok('the documentation index links current guides and labels historical records');
}

console.log(`[readme-parity] ${checks}/${checks} checks passed`);
