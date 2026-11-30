#!/usr/bin/env node
/**
 * `moss sessions` must see the sessions of whichever context engine a
 * workspace runs on.
 *
 * The versioned engine is the default and writes a session to
 * `runtime/context.sqlite` without mirroring it into JSONL. `moss sessions`
 * once built its own `JsonlSessionStore`, so it listed, searched, exported and
 * deleted only legacy files, while `moss resume` on the same workspace found
 * the session. Both now go through `createWorkspaceSessionStore`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'dist/cli.js');
const sdk = await import(pathToFileURL(path.join(root, 'dist/index.js')).href);
const startedAt = Date.now();
let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[sessions-engine] ok ${name}`);
};
const fail = (message) => {
  console.error(`[sessions-engine] FAIL ${message}`);
  process.exit(1);
};

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-sessions-engine-'));
  fs.mkdirSync(path.join(dir, '.moss', 'sessions'), { recursive: true });
  return dir;
}

async function run(cwd, args, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-sessions-engine-home-'));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-sessions-engine-config-'));
  const result = await captureProcess(process.execPath, [cli, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      MOSS_CONFIG_DIR: configDir,
      MOSS_NO_RDK_DOCS: '1',
      MOSS_NO_TUI: '1',
      ...env,
    },
    timeoutMs: 60_000,
  });
  return { ...result, out: result.stdout ?? '', err: result.stderr ?? '' };
}

// 1. A session that exists only in the versioned store, as the default engine
//    writes it: the runtime's own construction, two messages, no JSONL file.
const versioned = workspace();
const store = new sdk.VersionedSessionStore(
  path.join(versioned, '.moss', 'runtime', 'context.sqlite'),
  new sdk.JsonlSessionStore({ dir: path.join(versioned, '.moss', 'sessions') })
);
await store.appendMessage('engine-probe', { role: 'user', content: 'needle for sessions search' });
await store.appendMessage('engine-probe', {
  role: 'assistant',
  content: 'the only copy is in context.sqlite',
});
store.close?.();
if (fs.readdirSync(path.join(versioned, '.moss', 'sessions')).length !== 0) {
  fail('the seeded session leaked into JSONL, so this probe would prove nothing');
}

const listed = await run(versioned, ['sessions', 'list', '--json']);
const parsed = JSON.parse(listed.out.trim().split('\n').at(-1) ?? '{}');
if (parsed.total !== 1 || parsed.sessions?.[0]?.key !== 'engine-probe') {
  fail(
    `sessions list does not see the default engine's session: ${listed.out.trim()} ${listed.err.trim()}`
  );
}
ok('sessions list sees a session that exists only in the versioned store');

const searched = await run(versioned, ['sessions', 'search', 'needle']);
if (!/engine-probe/.test(searched.out) || !/needle/.test(searched.out)) {
  fail(
    `sessions search misses the default engine's session: ${searched.out.trim()} ${searched.err.trim()}`
  );
}
ok('sessions search finds it');

const exportedPath = path.join(versioned, 'export.md');
const exported = await run(versioned, ['sessions', 'export', 'engine-probe', '--out=export.md']);
const exportedText = fs.existsSync(exportedPath) ? fs.readFileSync(exportedPath, 'utf8') : '';
if (!/only copy is in context\.sqlite/.test(exportedText)) {
  fail(
    `sessions export has no message of the default engine's session: ${exported.out.trim()} ${exported.err.trim()}`
  );
}
ok('sessions export writes its messages');

const deleted = await run(versioned, ['sessions', 'delete', 'engine-probe', '--yes']);
const after = JSON.parse(
  (await run(versioned, ['sessions', 'list', '--json'])).out.trim().split('\n').at(-1) ?? '{}'
);
if (!/Deleted/.test(deleted.out + deleted.err) || after.total !== 0) {
  fail(
    `sessions delete did not remove it: ${(deleted.out + deleted.err).trim()} then total=${after.total}`
  );
}
ok('sessions delete removes it, and the list is empty after');

// 2. A legacy workspace, JSONL only and no versioned store, keeps working on
//    both engine settings.
const legacy = workspace();
await new sdk.JsonlSessionStore({ dir: path.join(legacy, '.moss', 'sessions') }).appendMessage(
  'legacy-probe',
  { role: 'user', content: 'written by the legacy engine' }
);
for (const env of [{}, { MOSS_CONTEXT_ENGINE: 'legacy' }]) {
  const result = await run(legacy, ['sessions', 'list', '--json'], env);
  const json = JSON.parse(result.out.trim().split('\n').at(-1) ?? '{}');
  if (json.total !== 1 || json.sessions?.[0]?.key !== 'legacy-probe') {
    fail(
      `a JSONL-only session is not listed with ${JSON.stringify(env)}: ${result.out.trim()} ${result.err.trim()}`
    );
  }
}
ok('a JSONL-only session is listed on the default engine and on an explicit legacy engine');

for (const dir of [versioned, legacy]) fs.rmSync(dir, { recursive: true, force: true });
console.log(`[sessions-engine] ${checks} checks passed in ${Date.now() - startedAt}ms`);
