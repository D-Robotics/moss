#!/usr/bin/env node
/**
 * SDK host MCP API probe: a host hands the package-root API a list of server
 * configs (one stdio, one streamable-http, one dead) and gets the wire-named
 * tools, the prompt layer and per-server status back, calls a tool through it,
 * and receives a per-server failure without the healthy servers going down.
 *
 * The transports are real; the servers are fake, so no network and no model
 * call. The stdio server is scripts/verify/fixtures/mcp-host-fixture.mjs (it
 * reports the child env / cwd it received and logs every tools/call), and the
 * streamable-http server is a loopback node:http server in this file that
 * rejects any request without the resolver-minted bearer token. Every check
 * asserts on what the fake server actually observed, not just on a message.
 *
 * Root reachability is part of the contract: this probe imports the MCP host
 * API from dist/index.js, the SDK root, not from a package deep path.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HOST_FIXTURE_AUDIO_BASE64,
  HOST_FIXTURE_BINARY_BASE64,
  HOST_FIXTURE_IMAGE_BASE64,
  HOST_FIXTURE_STRUCTURED_CONTENT,
} from './fixtures/mcp-host-fixture-data.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const fixture = path.join(root, 'scripts/verify/fixtures/mcp-host-fixture.mjs');
const sdk = await import(pathToFileURL(path.join(root, 'dist/index.js')).href);

const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push(`PASS ${name}`);
  } catch (err) {
    checks.push(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-mcp-host-ws-')));
const otherCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-mcp-host-cwd-')));
const callLog = path.join(workspace, 'stdio-calls.log');
fs.writeFileSync(callLog, '');

const readCallLog = () =>
  fs
    .readFileSync(callLog, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');

/** Every host port is asked with the registry workspace; capture what it was. */
const credentialRequests = [];
const failureReports = [];
const registeredTools = [];

const stdioConfig = {
  name: 'mock-host',
  transport: 'stdio',
  command: process.execPath,
  args: [fixture],
  env: { MCP_HOST_CALL_LOG: callLog },
};
const httpConfig = {
  name: 'http-host',
  transport: 'http',
  url: '',
  headers: { 'x-config-token': 'cfg-value' },
};
const brokenConfig = {
  name: 'broken-host',
  transport: 'stdio',
  command: process.execPath,
  args: ['-e', 'process.exit(1)'],
  connectTimeoutMs: 2000,
};

const resolveCredentials = async (request) => {
  credentialRequests.push(request);
  if (request.server.name === 'http-host') {
    return {
      headers: { authorization: 'Bearer http-token' },
      env: { MCP_HOST_TOKEN: 'http-env-ignored' },
    };
  }
  return { env: { MCP_HOST_TOKEN: 'stdio-token' } };
};

// ---------------------------------------------------------------------------
// Fake streamable-http MCP server on loopback. It rejects requests without the
// resolver's bearer token, records the headers it saw, and records tool calls.
// ---------------------------------------------------------------------------
const httpCalls = [];
const httpRequestHeaders = [];
const httpServer = http.createServer(async (request, response) => {
  httpRequestHeaders.push({ ...request.headers });
  if (request.method === 'GET') {
    // No server-to-client stream: the spec's explicit "not offered" answer.
    response.writeHead(405).end();
    return;
  }
  if (request.method === 'DELETE') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    return;
  }
  if (request.headers.authorization !== 'Bearer http-token') {
    response.writeHead(401, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'missing host bearer token' },
      })
    );
    return;
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const message = JSON.parse(raw || '{}');
  if (message.id === undefined) {
    response.writeHead(202).end();
    return;
  }
  const reply = (result) =>
    response
      .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'probe-session' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'http-host-fixture', version: '1.0.0' },
    });
    return;
  }
  if (message.method === 'tools/list') {
    reply({
      tools: [
        {
          name: 'http_echo',
          description: 'HTTP fixture echo',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        },
      ],
    });
    return;
  }
  if (message.method === 'tools/call') {
    assert.equal(message.params.arguments.text, 'ok');
    httpCalls.push(message.params.name);
    reply({ content: [{ type: 'text', text: `http:${message.params.arguments.text}` }] });
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'method not found' },
    })
  );
});
await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
const httpAddress = httpServer.address();
assert.ok(httpAddress && typeof httpAddress === 'object');
httpConfig.url = `http://127.0.0.1:${httpAddress.port}/mcp`;

// ---------------------------------------------------------------------------
// 1. The SDK root exposes the whole host-facing MCP API.
// ---------------------------------------------------------------------------
await check('the SDK root exports the MCP host API', async () => {
  const exported = [
    'McpToolRegistry',
    'McpClient',
    'mcpToolWireName',
    'mcpServerWirePrefix',
    'buildMcpPromptLayer',
    'buildMcpStableIndex',
    'mcpSearchToolDeclaration',
    'mcpResourceToolDeclaration',
    'mcpPromptToolDeclaration',
    'matchesToolPattern',
    'capToolDescription',
    'MAX_MCP_TOOL_DESCRIPTION_CHARS',
    'resolveMcpClientTimeouts',
  ];
  for (const name of exported) {
    assert.ok(sdk[name] !== undefined, `dist/index.js does not export ${name}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Wire naming is one function, used by the registry and callable by a host.
// ---------------------------------------------------------------------------
await check('wire naming: helpers and the catalog agree, illegal chars/length capped', async () => {
  assert.equal(sdk.mcpServerWirePrefix('mock-host'), 'mcp__mock-host__');
  assert.equal(sdk.mcpToolWireName('mock-host', 'host_echo'), 'mcp__mock-host__host_echo');
  assert.equal(sdk.mcpToolWireName('bad server!', 'a b'), 'mcp__bad_server___a_b');
  assert.equal(sdk.mcpToolWireName('srv', 'x'), `mcp__srv__x`, 'short names are not hashed');
  const longWire = sdk.mcpToolWireName('a'.repeat(40), 'b'.repeat(40));
  assert.ok(longWire.length <= 64, `wire name too long: ${longWire}`);
  assert.equal(longWire, sdk.mcpToolWireName('a'.repeat(40), 'b'.repeat(40)), 'hash is stable');
  assert.equal(
    sdk.mcpSearchToolDeclaration('mock-host').name,
    sdk.mcpServerWirePrefix('mock-host') + 'search'
  );
});

// ---------------------------------------------------------------------------
// 3. The host hands over configs and gets tools + prompt layer + status back.
// ---------------------------------------------------------------------------
let registry;
let mockEcho;
try {
  registry = await sdk.McpToolRegistry.connectAll([stdioConfig, httpConfig], {
    workspaceDir: workspace,
    resolveCredentials,
    reportFailure: (failure) => failureReports.push(failure),
    registerTool: (tool) => registeredTools.push(tool.name),
  });

  await check('connectAll brings up a stdio and a streamable-http server', async () => {
    const statuses = registry.getStatuses();
    assert.equal(statuses.length, 2, 'two status rows');
    assert.deepEqual(
      statuses.map((status) => [status.name, status.state]),
      [
        ['mock-host', 'connected'],
        ['http-host', 'connected'],
      ]
    );
  });

  await check('per-server status carries the exposed tool count', async () => {
    const byName = Object.fromEntries(registry.getStatuses().map((s) => [s.name, s]));
    // 3 meta-tools (search/resources/prompts) + the server's own tools.
    assert.equal(byName['mock-host'].toolCount, 11);
    assert.equal(byName['http-host'].toolCount, 4);
    assert.equal(byName['mock-host'].error, undefined);
  });

  await check('the catalogs expose the wire-named tools, without schemas', async () => {
    const catalog = registry.getCatalog();
    const names = catalog.map((entry) => entry.wireName).sort();
    assert.deepEqual(names, [
      'mcp__http-host__http_echo',
      'mcp__mock-host__host_audio',
      'mcp__mock-host__host_binary',
      'mcp__mock-host__host_cwd',
      'mcp__mock-host__host_echo',
      'mcp__mock-host__host_env',
      'mcp__mock-host__host_hidden',
      'mcp__mock-host__host_image',
      'mcp__mock-host__host_structured',
    ]);
    for (const entry of catalog) {
      assert.equal(entry.wireName, sdk.mcpToolWireName(entry.server, entry.tool));
      assert.ok(entry.description.length > 0, 'catalog keeps a description');
    }
  });

  await check(
    'available tools are the per-server search/resources/prompts meta-tools',
    async () => {
      const names = registry
        .getTools()
        .map((tool) => tool.name)
        .sort();
      assert.deepEqual(names, [
        'mcp__http-host__prompts',
        'mcp__http-host__resources',
        'mcp__http-host__search',
        'mcp__mock-host__prompts',
        'mcp__mock-host__resources',
        'mcp__mock-host__search',
      ]);
    }
  );

  await check('the prompt layer is the exact cache-stable server index', async () => {
    const expected = [
      '## MCP Tool Servers',
      'Server tools are not inlined. Call `mcp__<server>__search`, then `mcp__<server>__<tool>`.',
      '- http-host: `mcp__http-host__search`',
      '- mock-host: `mcp__mock-host__search`',
    ].join('\n');
    assert.equal(registry.buildPromptLayer(), expected);
    assert.equal(sdk.buildMcpPromptLayer(registry), expected);
    assert.equal(sdk.buildMcpStableIndex(['mock-host', 'http-host']), expected);
  });

  await check('search lists the server tools and makes them callable', async () => {
    const searchTool = registry.getSearchTool('mock-host');
    assert.ok(searchTool, 'search tool exists');
    const listing = await searchTool.execute(
      {},
      { workspaceDir: workspace, sessionKey: 'probe', toolCallId: 'search' }
    );
    assert.match(listing, /mcp__mock-host__host_echo: Echo the given text/);
    assert.match(listing, /All of them are now registered and callable/);
    assert.ok(
      registeredTools.includes('mcp__mock-host__host_echo'),
      'the revealed tool was installed through the host registerTool hook'
    );
  });

  await check('a call goes through the real registry and the stdio server', async () => {
    mockEcho = await registry.resolveCallableTool('mcp__mock-host__host_echo');
    assert.ok(mockEcho, 'the wire name resolves to a tool');
    const text = await mockEcho.execute(
      { text: 'hello' },
      { workspaceDir: workspace, sessionKey: 'probe', toolCallId: 'call-1' }
    );
    assert.equal(text, 'echo:hello');
    assert.deepEqual(readCallLog(), ['host_echo']);
  });

  // -------------------------------------------------------------------------
  // 3b. Result fidelity: the real-server tool keeps what the server sent.
  //     The legacy text flattening dropped structuredContent and turned an
  //     image into "[image: mime]", so both checks fail before the fix.
  // -------------------------------------------------------------------------
  const fidelityCtx = { workspaceDir: workspace, sessionKey: 'probe' };

  await check('structuredContent survives on the tool result', async () => {
    const tool = await registry.resolveCallableTool('mcp__mock-host__host_structured');
    assert.ok(tool, 'the structured wire name resolves to a tool');
    assert.equal(
      typeof tool.executeStructured,
      'function',
      'the registry registers a structured result path, not only execute()'
    );
    const structured = await tool.executeStructured({}, fidelityCtx);
    assert.ok(Array.isArray(structured.content), 'the structured result carries content blocks');
    const text = structured.content
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    const markerIndex = text.indexOf('[structuredContent]');
    assert.ok(
      markerIndex >= 0,
      `no [structuredContent] section in ${JSON.stringify(structured.content)}`
    );
    const payload = JSON.parse(text.slice(markerIndex + '[structuredContent]'.length).trim());
    assert.deepEqual(payload, HOST_FIXTURE_STRUCTURED_CONTENT, 'the JSON value survives unchanged');
  });

  await check('an image block reaches the result as an image part', async () => {
    const tool = await registry.resolveCallableTool('mcp__mock-host__host_image');
    assert.ok(tool, 'the image wire name resolves to a tool');
    const structured = await tool.executeStructured({}, fidelityCtx);
    const images = structured.content.filter((block) => block.type === 'image');
    assert.equal(
      images.length,
      1,
      `expected one image part in ${JSON.stringify(structured.content)}`
    );
    const [image] = images;
    assert.equal(image.mimeType, 'image/png', 'the server mimeType survives');
    assert.equal(image.data, HOST_FIXTURE_IMAGE_BASE64, 'the exact server bytes survive');
    const bytes = Buffer.from(image.data, 'base64');
    assert.equal(bytes.length, 70, 'the base64 carries the 70 PNG bytes the server sent');
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature intact');
  });

  await check('a text-only result keeps its exact legacy string in both paths', async () => {
    const text = await mockEcho.execute({ text: 'plain' }, fidelityCtx);
    assert.equal(text, 'echo:plain', 'execute() output is byte-identical to the pre-fix text');
    assert.equal(typeof mockEcho.executeStructured, 'function');
    const structured = await mockEcho.executeStructured({ text: 'plain' }, fidelityCtx);
    assert.deepEqual(
      structured.content,
      [{ type: 'text', text: 'echo:plain' }],
      'a text-only result adds no extra blocks'
    );
  });

  await check('execute() still returns the text form for a structuredContent result', async () => {
    const tool = await registry.resolveCallableTool('mcp__mock-host__host_structured');
    const text = await tool.execute({}, fidelityCtx);
    assert.equal(typeof text, 'string', 'string-only callers still receive a string');
    assert.match(text, /^structured:ok/, 'the server text mirror keeps its place');
    assert.match(text, /\[structuredContent\]/, 'the fallback text keeps the structured payload');
  });

  // -------------------------------------------------------------------------
  // 3c. Audio / non-image binary blocks: the shared ToolContentBlock contract
  //     cannot carry the bytes, so the host saves them through the per-call
  //     sink and the result text references what it saved. Without a sink the
  //     legacy placeholder is byte-identical to the pre-fix text.
  // -------------------------------------------------------------------------
  await check(
    'audio and binary blocks keep the exact legacy placeholder without a sink',
    async () => {
      const audioTool = await registry.resolveCallableTool('mcp__mock-host__host_audio');
      const audio = await audioTool.executeStructured({}, fidelityCtx);
      assert.deepEqual(audio.content, [
        { type: 'text', text: 'audio:ok' },
        { type: 'text', text: '[audio content]' },
      ]);
      const binaryTool = await registry.resolveCallableTool('mcp__mock-host__host_binary');
      const binary = await binaryTool.executeStructured({}, fidelityCtx);
      assert.deepEqual(binary.content, [
        { type: 'text', text: 'binary:ok' },
        { type: 'text', text: '[resource content]' },
      ]);
    }
  );

  await check(
    'the host sink persists the bytes and its reference text replaces the placeholder',
    async () => {
      const seen = [];
      const sink = (content) => {
        seen.push(content);
        return {
          text: `[saved ${content.kind} ${content.mimeType} ${Buffer.from(content.data, 'base64').length}B]`,
        };
      };
      const ctx = {
        ...fidelityCtx,
        toolCallId: 'audio-call',
        mcpBinaryContentSink: sink,
      };
      const audioTool = await registry.resolveCallableTool('mcp__mock-host__host_audio');
      const audio = await audioTool.executeStructured({}, ctx);
      assert.deepEqual(audio.content, [
        { type: 'text', text: 'audio:ok' },
        { type: 'text', text: '[saved audio audio/wav 44B]' },
      ]);
      const audioContent = seen[0];
      assert.equal(audioContent.server, 'mock-host');
      assert.equal(audioContent.serverTool, 'host_audio');
      assert.equal(audioContent.toolName, 'mcp__mock-host__host_audio');
      assert.equal(audioContent.kind, 'audio');
      assert.equal(audioContent.mimeType, 'audio/wav');
      assert.equal(
        audioContent.data,
        HOST_FIXTURE_AUDIO_BASE64,
        'the exact server bytes reach the sink'
      );
      assert.equal(audioContent.workspaceDir, workspace);
      assert.equal(audioContent.toolCallId, 'audio-call');
      assert.equal(audioContent.sessionKey, 'probe');
      // The string form goes through the same converter and the same reference.
      assert.equal(await audioTool.execute({}, ctx), 'audio:ok\n[saved audio audio/wav 44B]');

      const binaryTool = await registry.resolveCallableTool('mcp__mock-host__host_binary');
      const binary = await binaryTool.executeStructured({}, ctx);
      assert.deepEqual(binary.content, [
        { type: 'text', text: 'binary:ok' },
        { type: 'text', text: '[saved binary-resource application/pdf 15B]' },
      ]);
      const binaryContent = seen.find((content) => content.kind === 'binary-resource');
      assert.equal(binaryContent.uri, 'host://files/report.pdf');
      assert.equal(binaryContent.mimeType, 'application/pdf');
      assert.equal(binaryContent.data, HOST_FIXTURE_BINARY_BASE64);
    }
  );

  await check('a declining or throwing sink keeps the legacy placeholder', async () => {
    const audioTool = await registry.resolveCallableTool('mcp__mock-host__host_audio');
    const declined = await audioTool.executeStructured(
      {},
      { ...fidelityCtx, mcpBinaryContentSink: () => undefined }
    );
    assert.deepEqual(declined.content, [
      { type: 'text', text: 'audio:ok' },
      { type: 'text', text: '[audio content]' },
    ]);
    const throwing = await audioTool.execute(
      {},
      {
        ...fidelityCtx,
        mcpBinaryContentSink: () => {
          throw new Error('disk full');
        },
      }
    );
    assert.equal(throwing, 'audio:ok\n[audio content]', 'a broken sink never fails the call');
  });

  await check(
    'createAgent carries the binary sink to the registry tool through the loop',
    async () => {
      const saved = [];
      const scripted = {
        id: 'scripted-mcp-binary-sink',
        displayName: 'Scripted MCP binary host',
        capabilities: { streaming: false },
        async complete(request) {
          const blocks = request.messages.flatMap((message) =>
            Array.isArray(message.content) ? message.content : []
          );
          const answered = blocks.some(
            (block) =>
              block.type === 'tool_result' &&
              String(block.content ?? '').includes('AUDIO_SAVED_LOCALLY')
          );
          if (answered) {
            return {
              stopReason: 'end_turn',
              content: [{ type: 'text', text: 'saw the saved audio' }],
            };
          }
          return {
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'probe-audio-e2e',
                name: 'mcp__mock-host__host_audio',
                input: {},
              },
            ],
          };
        },
      };
      const agent = sdk.createAgent({
        llmProvider: scripted,
        sessionStore: new sdk.InMemorySessionStore(),
        workspaceDir: workspace,
        domainPrompt: false,
        maxLLMRetries: 0,
        mcpBinaryContentSink: (content) => {
          saved.push(content);
          return { text: 'AUDIO_SAVED_LOCALLY /tmp/answer.wav' };
        },
      });
      try {
        for (const tool of registry.getTools()) agent.tools.register(tool);
        agent.tools.register(await registry.resolveCallableTool('mcp__mock-host__host_audio'));
        // Registering everything is unnecessary; the audio tool is what the run calls.
        await agent.chat('mcp-binary-e2e', 'call the mcp audio tool', { maxTurns: 3 });
        const messages = JSON.stringify(
          await agent.config.sessionStore.loadMessages('mcp-binary-e2e')
        );
        assert.equal(saved.length, 1, 'the agent config sink was asked once');
        assert.equal(saved[0].workspaceDir, workspace, 'the run workspace reaches the sink');
        assert.match(
          messages,
          /AUDIO_SAVED_LOCALLY/,
          'the reference text is what the model received'
        );
        assert.doesNotMatch(
          messages,
          /\[audio content\]/,
          'the placeholder is gone when the sink saves'
        );
      } finally {
        await agent.close();
      }
    }
  );

  await check('revealTools installs exactly the requested catalog entries', async () => {
    const revealed = registry.revealTools(['mcp__http-host__http_echo', 'mcp__nope__none']);
    assert.deepEqual(revealed, ['mcp__http-host__http_echo']);
  });

  await check('a call goes through the streamable-http transport with merged headers', async () => {
    const tool = await registry.resolveCallableTool('mcp__http-host__http_echo');
    assert.ok(tool, 'the http wire name resolves to a tool');
    const text = await tool.execute(
      { text: 'ok' },
      { workspaceDir: workspace, sessionKey: 'probe', toolCallId: 'call-2' }
    );
    assert.equal(text, 'http:ok');
    assert.deepEqual(httpCalls, ['http_echo']);
    const lastHeaders = httpRequestHeaders[httpRequestHeaders.length - 1];
    assert.equal(
      lastHeaders.authorization,
      'Bearer http-token',
      'resolver header reached the server'
    );
    assert.equal(lastHeaders['x-config-token'], 'cfg-value', 'config header was kept');
  });

  await check('the prompts and resources meta-tools reach the stdio server', async () => {
    const promptTool = await registry.resolveCallableTool('mcp__mock-host__prompts');
    const promptText = await promptTool.execute(
      { name: 'host_greet', arguments: { who: 'moss' } },
      { workspaceDir: workspace, sessionKey: 'probe' }
    );
    assert.equal(promptText, 'user:\nHello moss');
    const resourceTool = await registry.resolveCallableTool('mcp__mock-host__resources');
    const resourceText = await resourceTool.execute(
      { uri: 'host://doc/one' },
      { workspaceDir: workspace, sessionKey: 'probe' }
    );
    assert.equal(resourceText, 'host resource content');
    const catalog = await registry.promptCatalog();
    assert.deepEqual(
      catalog.prompts.map((entry) => entry.name),
      ['host_greet']
    );
    assert.deepEqual(catalog.failures, []);
  });

  // -------------------------------------------------------------------------
  // 4. The credential port: asked per server, merged over the config.
  // -------------------------------------------------------------------------
  await check('the credential resolver is asked per server with the workspace', async () => {
    const asked = Object.fromEntries(credentialRequests.map((req) => [req.server.name, req]));
    assert.deepEqual(Object.keys(asked).sort(), ['http-host', 'mock-host']);
    assert.equal(asked['mock-host'].workspaceDir, workspace);
    assert.equal(asked['mock-host'].server.transport, 'stdio');
    assert.equal(asked['http-host'].server.transport, 'http');
  });

  await check('resolver env reached the stdio child, resolver header the http server', async () => {
    const envTool = await registry.resolveCallableTool('mcp__mock-host__host_env');
    assert.equal(
      await envTool.execute({}, { workspaceDir: workspace, sessionKey: 'probe' }),
      'env:stdio-token'
    );
    assert.equal(httpCalls.length, 1, 'http server was reached over the resolved token');
  });

  // -------------------------------------------------------------------------
  // 5. The workspace port: stdio children start in it, config cwd wins.
  // -------------------------------------------------------------------------
  await check('a stdio server without its own cwd starts in the host workspace', async () => {
    const cwdTool = await registry.resolveCallableTool('mcp__mock-host__host_cwd');
    assert.equal(
      await cwdTool.execute({}, { workspaceDir: workspace, sessionKey: 'probe' }),
      `cwd:${workspace}`
    );
  });

  await check('an explicit server cwd still wins over the host workspace', async () => {
    const cwdRegistry = await sdk.McpToolRegistry.connectAll(
      [{ ...stdioConfig, name: 'cwd-host', env: undefined, cwd: otherCwd }],
      { workspaceDir: workspace }
    );
    try {
      const tool = await cwdRegistry.resolveCallableTool('mcp__cwd-host__host_cwd');
      assert.equal(
        await tool.execute({}, { workspaceDir: workspace, sessionKey: 'probe' }),
        `cwd:${otherCwd}`
      );
    } finally {
      await cwdRegistry.closeAll();
    }
  });

  // -------------------------------------------------------------------------
  // 6. The approval port: per call, only an exact true grants, denial never
  //    reaches the server, meta-tools are never gated.
  // -------------------------------------------------------------------------
  await check('a denied MCP tool call never reaches the server', async () => {
    const before = readCallLog();
    let seen;
    const policy = (request) => {
      seen = request;
      return false;
    };
    await assert.rejects(
      () =>
        mockEcho.execute(
          { text: 'denied' },
          {
            workspaceDir: workspace,
            sessionKey: 'probe',
            toolCallId: 'call-denied',
            mcpToolApprovalPolicy: policy,
          }
        ),
      /was not approved by the host/
    );
    assert.deepEqual(readCallLog(), before, 'the server saw no tools/call');
    assert.equal(seen.toolName, 'mcp__mock-host__host_echo');
    assert.equal(seen.serverTool, 'host_echo');
    assert.equal(seen.server, 'mock-host');
    assert.deepEqual(seen.input, { text: 'denied' });
    assert.equal(seen.workspaceDir, workspace);
    assert.equal(seen.toolCallId, 'call-denied');
    assert.equal(registry.getStatuses()[0].state, 'connected', 'a denial is not a server failure');
    assert.equal(failureReports.length, 0, 'a denial is not a connection failure');
  });

  await check('an approved call runs, and false / truthy-non-true policies deny', async () => {
    const ctx = (policy) => ({
      workspaceDir: workspace,
      sessionKey: 'probe',
      toolCallId: 'call-policy',
      mcpToolApprovalPolicy: policy,
    });
    assert.equal(await mockEcho.execute({ text: 'yes' }, ctx(true)), 'echo:yes');
    assert.equal(
      await mockEcho.execute(
        { text: 'predicate' },
        ctx((request) => request.serverTool === 'host_echo')
      ),
      'echo:predicate'
    );
    await assert.rejects(() => mockEcho.execute({ text: 'false' }, ctx(false)), /not approved/);
    // Only an exact `true` grants: a JavaScript truthy non-boolean does not.
    await assert.rejects(
      () =>
        mockEcho.execute(
          { text: 'truthy' },
          ctx(() => 1)
        ),
      /not approved/
    );
    assert.equal(await mockEcho.execute({ text: 'open' }, ctx(undefined)), 'echo:open');
  });

  await check(
    'createAgent carries the policy to the registry tool through the real loop',
    async () => {
      const policySeen = [];
      const runAgent = async (sessionKey, policy) => {
        const scripted = {
          id: `scripted-mcp-host-${policy ? 'allow' : 'deny'}`,
          displayName: 'Scripted MCP host',
          capabilities: { streaming: false },
          async complete(request) {
            const seen = JSON.stringify(request.messages);
            if (seen.includes('mcp-host-e2e')) {
              return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
            }
            return {
              stopReason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'probe-mcp-e2e',
                  name: 'mcp__mock-host__host_echo',
                  input: { text: 'mcp-host-e2e' },
                },
              ],
            };
          },
        };
        const agent = sdk.createAgent({
          llmProvider: scripted,
          sessionStore: new sdk.InMemorySessionStore(),
          workspaceDir: workspace,
          domainPrompt: false,
          maxLLMRetries: 0,
          ...(policy ? { mcpToolApprovalPolicy: policy } : {}),
        });
        for (const tool of registry.getTools()) agent.tools.register(tool);
        agent.tools.register(await registry.resolveCallableTool('mcp__mock-host__host_echo'));
        try {
          await agent.chat(sessionKey, 'call the mcp echo tool', { maxTurns: 3 });
          return JSON.stringify(await agent.config.sessionStore.loadMessages(sessionKey));
        } finally {
          await agent.close();
        }
      };

      const allowed = await runAgent('mcp-host-e2e-allow', (request) => {
        policySeen.push(request.toolName);
        return true;
      });
      assert.deepEqual(policySeen, ['mcp__mock-host__host_echo']);
      assert.match(allowed, /echo:mcp-host-e2e/, 'the approved call ran through the agent loop');

      const denied = await runAgent('mcp-host-e2e-deny', () => false);
      assert.match(denied, /was not approved by the host/);
      assert.doesNotMatch(
        denied,
        /echo:mcp-host-e2e/,
        'the denied call never produced a server result'
      );
    }
  );

  await check('meta-tools are not gated by the tool approval policy', async () => {
    const searchTool = registry.getSearchTool('mock-host');
    const listing = await searchTool.execute(
      { query: 'host' },
      {
        workspaceDir: workspace,
        sessionKey: 'probe',
        mcpToolApprovalPolicy: () => false,
      }
    );
    assert.match(listing, /mcp__mock-host__host_echo/);
  });

  // -------------------------------------------------------------------------
  // 6b. The visibility port: a host hides the tools its own policy denies, so
  //     the model never sees (and never spends a turn on) a refused tool.
  // -------------------------------------------------------------------------
  const visibilityRequests = [];
  const visibleRegisteredTools = [];
  const visibilityRegistry = await sdk.McpToolRegistry.connectAll([stdioConfig], {
    workspaceDir: workspace,
    isToolVisible: (request) => {
      visibilityRequests.push(request);
      return request.serverTool !== 'host_hidden';
    },
    registerTool: (tool) => visibleRegisteredTools.push(tool.name),
  });
  try {
    await check('a hidden tool is left out of the catalog, counts and prompt surface', async () => {
      const catalog = visibilityRegistry.getCatalog();
      assert.equal(
        catalog.some((entry) => entry.tool === 'host_hidden'),
        false,
        'the hidden tool is not in the catalog'
      );
      assert.equal(
        catalog.some((entry) => entry.tool === 'host_echo'),
        true,
        'the other server tools stay'
      );
      const status = visibilityRegistry.getStatuses()[0];
      // 3 meta-tools + 7 visible server tools (hidden one excluded).
      assert.equal(status.toolCount, 10);
      assert.equal(status.state, 'connected');
      const echoRequest = visibilityRequests.find((request) => request.serverTool === 'host_echo');
      assert.deepEqual(echoRequest, {
        server: 'mock-host',
        serverTool: 'host_echo',
        wireName: 'mcp__mock-host__host_echo',
      });
      assert.equal(
        visibilityRegistry.buildPromptLayer(),
        sdk.buildMcpStableIndex(['mock-host']),
        'the cache-stable prompt index is unchanged (names only)'
      );
    });

    await check(
      'a hidden tool is skipped by the search listing and cannot be revealed',
      async () => {
        const searchTool = visibilityRegistry.getSearchTool('mock-host');
        const listing = await searchTool.execute(
          { refresh: true },
          { workspaceDir: workspace, sessionKey: 'probe' }
        );
        assert.match(listing, /mcp__mock-host__host_echo/);
        assert.doesNotMatch(listing, /host_hidden/, 'the search listing never names it');
        assert.match(listing, /1 hidden by the host/, 'the listing says a tool is withheld');
        assert.equal(visibleRegisteredTools.includes('mcp__mock-host__host_hidden'), false);
        assert.deepEqual(visibilityRegistry.revealTools(['mcp__mock-host__host_hidden']), []);
      }
    );

    await check(
      'a hidden tool is refused with the same reason the missing-tool path gives',
      async () => {
        const before = readCallLog();
        await assert.rejects(
          () => visibilityRegistry.resolveCallableTool('mcp__mock-host__host_hidden'),
          /hidden by the host tool visibility policy/
        );
        assert.match(
          visibilityRegistry.missingToolReason('mcp__mock-host__host_hidden') ?? '',
          /hidden by the host tool visibility policy/,
          'describeMissingTool explains the same decision'
        );
        assert.deepEqual(readCallLog(), before, 'the hidden tool never reached the server');
      }
    );

    await check('a tool revealed before the host hid it cannot run either', async () => {
      let hostHidEcho = false;
      const dynamicRegistry = await sdk.McpToolRegistry.connectAll([stdioConfig], {
        workspaceDir: workspace,
        isToolVisible: (request) =>
          request.serverTool !== 'host_hidden' &&
          !(hostHidEcho && request.serverTool === 'host_echo'),
      });
      try {
        const echoTool = await dynamicRegistry.resolveCallableTool('mcp__mock-host__host_echo');
        assert.ok(echoTool, 'the tool resolves while the host shows it');
        hostHidEcho = true;
        const before = readCallLog();
        await assert.rejects(
          () =>
            echoTool.execute(
              { text: 'late' },
              { workspaceDir: workspace, sessionKey: 'probe', toolCallId: 'call-late' }
            ),
          /hidden by the host tool visibility policy/
        );
        await assert.rejects(
          () =>
            echoTool.executeStructured(
              { text: 'late' },
              { workspaceDir: workspace, sessionKey: 'probe' }
            ),
          /hidden by the host tool visibility policy/,
          'the structured path refuses too'
        );
        assert.equal(
          dynamicRegistry.getCatalog().some((entry) => entry.tool === 'host_echo'),
          false,
          'the catalog reflects the host decision as well'
        );
        assert.deepEqual(readCallLog(), before, 'the server saw no call');
      } finally {
        await dynamicRegistry.closeAll();
      }
    });

    await check(
      'a throwing visibility filter hides that tool without breaking the registry',
      async () => {
        const noisyRegistry = await sdk.McpToolRegistry.connectAll([stdioConfig], {
          workspaceDir: workspace,
          isToolVisible: (request) => {
            if (request.serverTool === 'host_env') throw new Error('host filter bug');
            return true;
          },
        });
        try {
          assert.equal(noisyRegistry.getStatuses()[0].state, 'connected');
          assert.equal(
            noisyRegistry.getCatalog().some((entry) => entry.tool === 'host_env'),
            false,
            'the tool whose answer threw is hidden'
          );
          assert.equal(
            noisyRegistry.getCatalog().some((entry) => entry.tool === 'host_echo'),
            true,
            'the other tools are unaffected'
          );
        } finally {
          await noisyRegistry.closeAll();
        }
      }
    );
  } finally {
    await visibilityRegistry.closeAll().catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // 7. A dead server is reported per server and leaves the others running.
  // -------------------------------------------------------------------------
  const brokenRegistry = await sdk.McpToolRegistry.connectAll(
    [stdioConfig, httpConfig, brokenConfig],
    {
      workspaceDir: workspace,
      resolveCredentials,
      reportFailure: (failure) => failureReports.push(failure),
    }
  );
  try {
    await check('a dead server is failed, the healthy ones stay connected', async () => {
      const byName = Object.fromEntries(
        brokenRegistry.getStatuses().map((status) => [status.name, status])
      );
      assert.equal(byName['broken-host'].state, 'failed');
      assert.ok(byName['broken-host'].error.length > 0, 'the failure carries its reason');
      assert.equal(byName['mock-host'].state, 'connected');
      assert.equal(byName['http-host'].state, 'connected');
    });

    await check('the failure is reported once with phase, state and workspace', async () => {
      const broken = failureReports.filter((report) => report.server === 'broken-host');
      assert.equal(broken.length, 1);
      assert.equal(broken[0].phase, 'connect');
      assert.equal(broken[0].state, 'failed');
      assert.equal(typeof broken[0].error, 'string');
      assert.ok(broken[0].error.length > 0);
      assert.equal(broken[0].workspaceDir, workspace);
    });

    await check('the prompt layer and catalog skip the dead server, calls still work', async () => {
      assert.equal(
        brokenRegistry.buildPromptLayer(),
        sdk.buildMcpStableIndex(['mock-host', 'http-host'])
      );
      assert.equal(
        sdk.buildMcpStableIndex(['mock-host', 'http-host', 'broken-host']),
        [
          '## MCP Tool Servers',
          'Server tools are not inlined. Call `mcp__<server>__search`, then `mcp__<server>__<tool>`.',
          '- broken-host: `mcp__broken-host__search`',
          '- http-host: `mcp__http-host__search`',
          '- mock-host: `mcp__mock-host__search`',
        ].join('\n')
      );
      assert.equal(
        brokenRegistry.getCatalog().some((entry) => entry.server === 'broken-host'),
        false
      );
      const echoTool = await brokenRegistry.resolveCallableTool('mcp__mock-host__host_echo');
      assert.equal(
        await echoTool.execute(
          { text: 'still alive' },
          { workspaceDir: workspace, sessionKey: 'probe' }
        ),
        'echo:still alive'
      );
    });

    await check('an unreachable server explains itself and resolves no tool', async () => {
      assert.match(
        brokenRegistry.missingToolReason('mcp__broken-host__host_echo') ?? '',
        /failed to connect/
      );
      assert.equal(
        await brokenRegistry.resolveCallableTool('mcp__broken-host__host_echo'),
        undefined
      );
      const searchTool = brokenRegistry.getSearchTool('broken-host');
      assert.ok(searchTool, 'the search meta-tool stays addressable for a failed server');
      await assert.rejects(
        () => searchTool.execute({}, { workspaceDir: workspace, sessionKey: 'probe' }),
        /did not start/
      );
    });

    await check('closeAll closes the live servers and is idempotent', async () => {
      // A server that never came up keeps its 'failed' verdict: closing is not
      // a retry, and the failure report it already emitted stays true.
      await brokenRegistry.closeAll();
      assert.deepEqual(
        brokenRegistry.getStatuses().map((status) => status.state),
        ['closed', 'closed', 'failed']
      );
      await brokenRegistry.closeAll();
      assert.deepEqual(
        brokenRegistry.getStatuses().map((status) => status.state),
        ['closed', 'closed', 'failed']
      );
    });
  } finally {
    await brokenRegistry.closeAll().catch(() => undefined);
  }

  await check('a throwing reporter does not break connect or the other servers', async () => {
    const noisy = await sdk.McpToolRegistry.connectAll([brokenConfig], {
      reportFailure: () => {
        throw new Error('host reporter bug');
      },
    });
    try {
      assert.equal(noisy.getStatuses()[0].state, 'failed');
    } finally {
      await noisy.closeAll();
    }
  });

  await check('a credential resolver throw fails only its own server', async () => {
    const resolverRegistry = await sdk.McpToolRegistry.connectAll(
      [{ ...stdioConfig, name: 'cred-throw-host', env: undefined }, stdioConfig],
      {
        workspaceDir: workspace,
        resolveCredentials: async (request) => {
          if (request.server.name === 'cred-throw-host') {
            throw new Error('no token for this host');
          }
          return {};
        },
      }
    );
    try {
      const byName = Object.fromEntries(
        resolverRegistry.getStatuses().map((status) => [status.name, status])
      );
      assert.equal(byName['cred-throw-host'].state, 'failed');
      assert.match(
        byName['cred-throw-host'].error,
        /credential resolution failed: no token for this host/
      );
      assert.equal(byName['mock-host'].state, 'connected');
    } finally {
      await resolverRegistry.closeAll();
    }
  });
} catch (err) {
  checks.push(`FAIL setup: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  await registry?.closeAll().catch(() => undefined);
  httpServer.closeAllConnections();
  await new Promise((resolve) => httpServer.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(otherCwd, { recursive: true, force: true });
}

for (const line of checks) console.log(`[mcp-host-api] ${line}`);
const failed = checks.filter((line) => line.startsWith('FAIL'));
if (failed.length > 0) {
  console.error(`[mcp-host-api] ${failed.length}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`[mcp-host-api] ${checks.length} checks passed`);
