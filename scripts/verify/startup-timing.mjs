#!/usr/bin/env node
/**
 * H2 probe — `MOSS_STARTUP_TIMING=1` prints one phased startup line; off by
 * default. Uses the offline mock provider, so no model call.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureProcess } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'dist/cli.js');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-timing-ws-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-timing-home-'));
fs.mkdirSync(path.join(home, '.config/moss'), { recursive: true });
// A configured provider is the common case, and its startup context-window probe
// used to force the undici dispatcher install (B18/B60).
const configuredHome = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-timing-configured-'));
fs.mkdirSync(path.join(configuredHome, '.config/moss'), { recursive: true });
fs.writeFileSync(
  path.join(configuredHome, '.config/moss/config.json'),
  JSON.stringify({
    provider: 'openai-compatible',
    model: 'm',
    // Nothing listens here: the probe fails immediately instead of waiting on a
    // real gateway, so the check stays offline and fast.
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    permissions: { defaultMode: 'full' },
  })
);

const run = (env) =>
  captureProcess(process.execPath, [cli, '-p', 'Reply with the single word ok.', '--mock'], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: home,
      MOSS_NO_RDK_DOCS: '1',
      MOSS_NO_TUI: '1',
      ...env,
    },
    timeoutMs: 120_000,
  });

/**
 * B18: what the boot graph actually loads, observed with a resolve hook instead
 * of a wall-clock timer (module load is the cost; the timer is noise).
 */
const preload = path.join(os.tmpdir(), `moss-modcount-${process.pid}.mjs`);
fs.writeFileSync(
  preload,
  [
    "import fs from 'node:fs';",
    "import module from 'node:module';",
    'const seen = new Set();',
    'module.registerHooks({',
    '  resolve(specifier, context, nextResolve) {',
    '    const result = nextResolve(specifier, context);',
    "    if (result && typeof result.url === 'string' && result.url.startsWith('file:')) seen.add(result.url);",
    '    return result;',
    '  },',
    '});',
    "process.on('exit', () => fs.writeFileSync(process.env.MOSS_MODCOUNT_OUT, JSON.stringify([...seen])));",
    '',
  ].join('\n')
);

let moduleCountRun = 0;
let lastBootStderr = '';
const bootGraph = async (extraEnv, args = [], checkOutput) => {
  const out = path.join(workspace, `modcount-${(moduleCountRun += 1)}.json`);
  const result = await captureProcess(process.execPath, ['--import', preload, cli, ...args], {
    // Without args the REPL hits EOF and exits after loading its startup graph.
    cwd: workspace,
    env: {
      ...process.env,
      HOME: home,
      MOSS_CONFIG_DIR: path.join(home, '.config/moss'),
      MOSS_NO_TUI: '1',
      MOSS_NO_RDK_DOCS: '1',
      MOSS_TRUST_WORKSPACE: '1',
      MOSS_MODCOUNT_OUT: out,
      // Only the explicit proxy case should exercise eager dispatcher setup.
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      ...extraEnv,
    },
    timeoutMs: 60_000,
  });
  lastBootStderr = `${result.stderr ?? ''}`;
  if (checkOutput) {
    assert.equal(result.status, 0, lastBootStderr);
    checkOutput(JSON.parse(result.stdout));
  }
  if (!fs.existsSync(out)) throw new Error('module-count hook did not record the boot graph');
  return JSON.parse(fs.readFileSync(out, 'utf8'));
};

const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push(`PASS ${name}`);
  } catch (err) {
    checks.push(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

const LINE_RE =
  /\[startup\] timing: entry=\d+ms proxy=\d+ms runtime=\d+ms config=\d+ms (env=\d+ms )?prompt=\d+ms agent=\d+ms mcp=\d+ms (probe=\d+ms )?skills=\d+ms total=\d+ms/;

await check('MOSS_STARTUP_TIMING=1 prints a phased, monotonic startup line', async () => {
  // One run covers both the shape and the ordering: a second spawn only
  // repeated the same provider round-trip and cost ~1s of the verify budget.
  const result = await run({ MOSS_STARTUP_TIMING: '1' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const line = `${result.stderr}`.split('\n').find((entry) => entry.includes('[startup] timing:'));
  assert.ok(line, `no timing line in stderr:\n${result.stderr}`);
  assert.match(line, LINE_RE);
  const values = Object.fromEntries(
    [...line.matchAll(/(\w+)=(\d+)ms/g)].map((match) => [match[1], Number(match[2])])
  );
  assert.ok(values.entry > 0 && values.entry <= values.proxy, line);
  assert.deepEqual(
    Object.values(values),
    Object.values(values).sort((a, b) => a - b),
    line
  );
  const labels = [...line.matchAll(/(\w+)=\d+ms/g)].map((match) => match[1]);
  assert.equal(new Set(labels).size, labels.length, `duplicate phase label: ${line}`);
  if (values.env !== undefined) assert.ok(values.config <= values.env, line);
  if (values.env !== undefined) assert.ok(values.env <= values.prompt, line);
  assert.ok(values.config <= values.prompt, line);
  assert.ok(values.prompt <= values.agent, line);
  assert.ok(values.agent <= values.mcp, line);
  assert.ok(values.mcp <= values.skills, line);
  if (values.probe !== undefined) assert.ok(values.probe <= values.skills, line);
  assert.ok(values.skills <= values.total, line);
});

await check(
  'boot without a proxy does not load undici (dispatcher installs at first request)',
  async () => {
    const files = await bootGraph({});
    assert.ok(
      files.some((file) => file.includes('/dist/cli/runtime.js')),
      'the REPL boot graph must include cli/runtime.js (probe did not reach the real boot path)'
    );
    assert.ok(
      !files.some((file) => file.endsWith('/dist/rsi/index.js')),
      'session startup pulled in the optional RSI module through the core barrel'
    );
    for (const name of [
      'ssh-device-connection',
      'workspace-sync',
      'observation',
      'device-actions',
      'task-actions',
    ]) {
      assert.ok(
        !files.some((file) => file.endsWith(`/dist/${name}.js`)),
        `${name} loaded before first use`
      );
    }
    assert.equal(
      files.some((file) => file.includes('/node_modules/undici/')),
      false,
      `undici loaded during boot (${files.filter((file) => file.includes('/node_modules/undici/')).length} modules): ${files
        .filter((file) => file.includes('/node_modules/undici/'))
        .slice(0, 3)
        .join(', ')}`
    );
  }
);

for (const [args, checkOutput] of [
  [['config', 'show', '--json'], (output) => assert.equal(output.schema, 'moss_cli_config.v1')],
  [['task', 'list', '--json'], (output) => assert.deepEqual(output, [])],
]) {
  await check(`${args.join(' ')} stays outside the agent boot graph`, async () => {
    const files = await bootGraph({}, args, checkOutput);
    for (const name of ['cli/runtime', 'agent/moss-agent', 'loop/agent-loop']) {
      assert.ok(!files.some((file) => file.endsWith(`/dist/${name}.js`)), `${name} loaded`);
    }
  });
}

await check('a configured provider does not load undici for the startup probe', async () => {
  const files = await bootGraph({
    HOME: configuredHome,
    MOSS_CONFIG_DIR: path.join(configuredHome, '.config/moss'),
    MOSS_STARTUP_TIMING: '1',
  });
  assert.ok(
    files.some((file) => file.includes('/dist/cli/runtime.js')),
    'the configured-provider boot must reach the real REPL boot path'
  );
  assert.ok(
    lastBootStderr.includes('probe='),
    `the startup context-window probe did not run:\n${lastBootStderr}`
  );
  const undici = files.filter((file) => file.includes('/node_modules/undici/'));
  assert.equal(
    undici.length,
    0,
    `the provider probe loaded undici without a proxy (${undici.length} modules): ${undici.slice(0, 3).join(', ')}`
  );
});

await check('a configured proxy still installs the dispatcher during boot', async () => {
  const files = await bootGraph({
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    no_proxy: '',
    NO_PROXY: '',
  });
  assert.ok(
    files.some((file) => file.includes('/node_modules/undici/')),
    'with HTTPS_PROXY set the dispatcher must be installed before any request'
  );
});

await check(
  'timing stays off and an offline turn does not install an HTTP dispatcher',
  async () => {
    const files = await bootGraph(
      {},
      ['-p', 'hi', '--mock', '--output-format', 'json'],
      (output) => {
        assert.equal(output.subtype, 'success');
        assert.equal(output.num_turns, 1);
        assert.match(output.result, /Mock mode/);
      }
    );
    assert.ok(!lastBootStderr.includes('[startup] timing:'));
    assert.ok(files.some((file) => file.endsWith('/dist/loop/agent-loop.js')));
    const httpModules = files.filter((file) => file.includes('/node_modules/undici/'));
    assert.equal(httpModules.length, 0, `offline turn loaded ${httpModules.length} HTTP modules`);
  }
);

await check('the flag is read as a boolean, not any non-empty string', async () => {
  const result = await run({ MOSS_STARTUP_TIMING: '0' });
  assert.equal(result.status, 0);
  assert.ok(!`${result.stdout}${result.stderr}`.includes('[startup] timing:'));
});

fs.rmSync(preload, { force: true });
for (const line of checks) console.log(`[startup-timing] ${line}`);
fs.rmSync(workspace, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(configuredHome, { recursive: true, force: true });
const failed = checks.filter((line) => line.startsWith('FAIL'));
if (failed.length > 0) {
  console.error(`[startup-timing] ${failed.length}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`[startup-timing] ${checks.length} checks passed`);
