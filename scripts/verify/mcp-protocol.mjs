#!/usr/bin/env node
/**
 * D4 protocol probe — resources / prompts round-trip against a local mock stdio
 * server, through both the real McpClient and `moss mcp test`.
 *
 * No network: the fixture is scripts/verify/fixtures/mcp-mock-server.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const fixture = path.join(root, 'scripts/verify/fixtures/mcp-mock-server.mjs');
const cli = path.join(root, 'dist/cli.js');
const { McpClient } = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/mcp/pi-client.js')).href
);
const { McpToolRegistry } = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/mcp/registry.js')).href
);

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-proto-home-'));
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-proto-ws-'));
fs.mkdirSync(path.join(home, '.config/moss'), { recursive: true });
fs.mkdirSync(path.join(ws, '.moss'), { recursive: true });
const server = { transport: 'stdio', command: process.execPath, args: [fixture] };
fs.writeFileSync(
  path.join(ws, '.moss/mcp.json'),
  JSON.stringify({ mcpServers: { mock: server } }, null, 2)
);

const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push(`PASS ${name}`);
  } catch (err) {
    checks.push(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

const config = { name: 'mock', ...server };
let client;
try {
  client = new McpClient(config, { connectTimeoutMs: 10_000, requestTimeoutMs: 10_000 });
  await client.connect();

  await check('tools/list reaches the server', async () => {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['mock_echo']
    );
  });
  await check('resources/list + resources/read round-trip', async () => {
    const resources = await client.listResources();
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, 'mock://doc/one');
    const read = await client.readResource('mock://doc/one');
    assert.equal(read.contents.length, 1);
    assert.equal(read.contents[0].text, 'mock resource content');
  });
  await check('prompts/list + prompts/get round-trip with arguments', async () => {
    const prompts = await client.listPrompts();
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].name, 'greet');
    const prompt = await client.getPrompt('greet', { who: 'moss' });
    assert.equal(prompt.messages.length, 1);
    const content = Array.isArray(prompt.messages[0].content)
      ? prompt.messages[0].content[0]
      : prompt.messages[0].content;
    assert.equal(content.text, 'Hello moss');
  });
  await check('an unknown resource is a protocol error, not silent empty text', async () => {
    await assert.rejects(() => client.readResource('mock://missing'));
    await client.listResources({ refresh: true });
  });
  await check('the client survives a method-not-found capabilities answer', async () => {
    // The mock answers unknown methods with -32601; a server without prompts
    // must not look like a connection failure.
    assert.equal(client.state, 'connected');
  });
} catch (err) {
  checks.push(`FAIL setup: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await client?.close().catch(() => undefined);
}

await check(
  'deferred search, resources, and prompts start through their public tools',
  async () => {
    let handshakes = 0;
    const registry = McpToolRegistry.connectInBackground([{ ...config, deferStart: true }], {
      resolveCredentials() {
        handshakes++;
        return {};
      },
    });
    try {
      const tools = Object.fromEntries(registry.getTools().map((tool) => [tool.name, tool]));
      const context = { workspaceDir: ws, sessionKey: 'mcp-deferred-probe' };
      assert.equal(registry.getStatuses()[0].state, 'deferred');
      const [search, direct, resource] = await Promise.all([
        tools['mcp__mock__search'].execute({}, context),
        registry.resolveCallableTool('mcp__mock__mock_echo'),
        registry.readResourceText('mock', 'mock://doc/one'),
      ]);
      assert.match(search, /mock_echo/);
      assert.equal(direct?.name, 'mcp__mock__mock_echo');
      assert.equal(resource.text, 'mock resource content');
      assert.equal(registry.getStatuses()[0].state, 'connected');
      assert.equal(handshakes, 1);
      assert.match(await tools['mcp__mock__resources'].execute({}, context), /mock:\/\/doc\/one/);
      assert.match(await tools['mcp__mock__prompts'].execute({}, context), /greet/);
    } finally {
      await registry.closeAll();
    }
  }
);

await check('the builtin can be disabled or replaced by an ordinary user server', async () => {
  const { effectiveMcpConfigs, formatMcpStatusLine } = await import(
    pathToFileURL(path.join(root, 'dist/cli/rdk-docs-mcp.js')).href
  );
  const configDir = path.join(home, 'config');
  const options = { configDir, workspaceDir: ws, env: {}, loadOptions: { projectServers: false } };
  assert.deepEqual(effectiveMcpConfigs({ ...options, rdkDocs: false }), []);
  assert.deepEqual(effectiveMcpConfigs({ ...options, env: { MOSS_NO_RDK_DOCS: '1' } }), []);
  assert.deepEqual(effectiveMcpConfigs(options), []);
  assert.deepEqual(effectiveMcpConfigs({ ...options, env: { MOSS_DEVICE_HOST: 'offline' } }), []);
  const board = { ...options, env: { MOSS_DEVICE_HOST: 'offline', MOSS_DEVICE_KIND: 'rdk' } };
  assert.equal(effectiveMcpConfigs(board)[0].name, 'rdk-docs');
  assert.deepEqual(effectiveMcpConfigs({ ...board, rdkDocs: false }), []);
  assert.equal(
    effectiveMcpConfigs({ ...options, rdkDocs: { package: 'rdk-docs-mcp@0.3.0' } })[0].name,
    'rdk-docs'
  );
  const [builtin] = effectiveMcpConfigs({ ...options, rdkDocs: true });
  assert.equal(builtin.deferStart, true);
  assert.match(
    formatMcpStatusLine({ name: builtin.name, state: 'deferred' }),
    /starts on first use|首次使用时启动/
  );
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    path.join(configDir, 'mcp.json'),
    JSON.stringify({ mcpServers: { 'rdk-docs': server } })
  );
  const overrides = effectiveMcpConfigs({ ...options, rdkDocs: true });
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].command, process.execPath);
  assert.notEqual(overrides[0].deferStart, true);
});

await check('CLI only starts builtin rdk-docs on use, including when waiting at exit', async () => {
  // Substitute a local stdio server for npx. Keep CLI config, timers, calls and
  // shutdown intact, including the first-use trigger on a resource mention.
  const script = path.join(home, 'local-mcp.mjs');
  const log = path.join(home, 'mcp-starts');
  const registry = pathToFileURL(path.join(root, 'packages/core/dist/mcp/registry.js')).href;
  fs.writeFileSync(
    script,
    `
    import { McpToolRegistry } from ${JSON.stringify(registry)};
    import fs from 'node:fs';
    const connect = McpToolRegistry.connectInBackground;
    McpToolRegistry.connectInBackground = (configs, opts) => {
      const docs = configs.find(config => config.name === 'rdk-docs');
      if (docs?.command !== 'npx') throw Error('Missing builtin server');
      docs.command = process.execPath;
      docs.args = [${JSON.stringify(fixture)}];
      fs.appendFileSync(${JSON.stringify(log)}, 'registered\\n');
      return connect(configs, { ...opts, onStatusChange(status) {
        if (status.name === 'rdk-docs') fs.appendFileSync(${JSON.stringify(log)}, status.state + '\\n');
        opts.onStatusChange?.(status);
      } });
    };
  `
  );
  const run = async (message, wait) => {
    fs.writeFileSync(log, '');
    const result = await captureProcess(
      process.execPath,
      ['--import', pathToFileURL(script).href, cli, '--mock', '-p', message],
      {
        cwd: ws,
        env: {
          HOME: home,
          USERPROFILE: home,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          MOSS_NO_TUI: '1',
          MOSS_WAIT_MCP_STARTUP: wait,
          MOSS_RDK_DOCS_PACKAGE: 'rdk-docs-mcp@0.3.0',
          MOSS_JEV_ENABLED: '0',
        },
        timeoutMs: 30_000,
      }
    );
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(log, 'utf8').trim().split('\n');
  };
  assert.deepEqual(await run('hello', '0'), ['registered']);
  assert.deepEqual(await run('hello', '1'), ['registered']);
  assert.equal(fs.existsSync(path.join(home, '.moss', 'cache', 'npx')), false);
  assert.deepEqual(await run('read @rdk-docs:mock://doc/one', '0'), ['registered', 'connected']);
  assert.equal(fs.existsSync(path.join(home, '.moss', 'cache', 'npx')), true);
});

await check('streamable HTTP uses pi-mcp for initialize, tools, and close', async () => {
  const server = http.createServer(async (request, response) => {
    if (request.method === 'DELETE') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const message = JSON.parse(raw || '{}');
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result;
    if (message.method === 'initialize') {
      result = {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'http-fixture', version: '1.0.0' },
      };
    } else if (message.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'http_echo',
            description: 'HTTP fixture echo',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      };
    } else if (message.method === 'tools/call') {
      result = {
        content: [{ type: 'text', text: `http:${message.params.arguments.text}` }],
      };
    } else {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'method not found' },
        })
      );
      return;
    }
    response
      .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'probe-session' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const httpClient = new McpClient({
    name: 'http-fixture',
    transport: 'http',
    url: `http://127.0.0.1:${address.port}/mcp`,
    connectTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  });
  try {
    await httpClient.connect();
    const tools = await httpClient.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['http_echo']
    );
    const result = await httpClient.callTool('http_echo', { text: 'ok' });
    assert.equal(result.content[0].text, 'http:ok');
  } finally {
    await httpClient.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// `moss mcp test` must now report tools, resources and prompts.
await check('moss mcp test lists tools, resources and prompts', async () => {
  const result = await captureProcess(process.execPath, [cli, 'mcp', 'test', 'mock'], {
    cwd: ws,
    env: {
      ...process.env,
      HOME: home,
      MOSS_LANG: 'en',
      MOSS_NO_RDK_DOCS: '1',
      MOSS_NO_TUI: '1',
    },
    timeoutMs: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const out = `${result.stdout}${result.stderr}`;
  assert.match(out, /1 tool\(s\)/);
  assert.match(out, /mock_echo/);
  assert.match(out, /1 resource\(s\)/);
  assert.match(out, /mock:\/\/doc\/one/);
  assert.match(out, /1 prompt\(s\)/);
  assert.match(out, /greet/);
});

for (const line of checks) console.log(`[mcp-protocol] ${line}`);
fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(ws, { recursive: true, force: true });
const failed = checks.filter((line) => line.startsWith('FAIL'));
if (failed.length > 0) {
  console.error(`[mcp-protocol] ${failed.length}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`[mcp-protocol] ${checks.length} checks passed`);
