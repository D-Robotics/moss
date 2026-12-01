#!/usr/bin/env node
/**
 * Minimal MCP stdio server for the SDK-host-API probe.
 *
 * It answers tools / resources / prompts over newline-delimited JSON-RPC and
 * exposes three signals the probe needs and a real server can prove:
 *
 * - `host_env` reports the child process's `MCP_HOST_TOKEN`, so a host
 *   credential resolver's `env` merge is observable in the tool result;
 * - `host_cwd` reports the realpath of the child's cwd, so the registry
 *   workspace / config `cwd` hand-off is observable;
 * - every `tools/call` is appended to the file named by `MCP_HOST_CALL_LOG`
 *   (when set), so a denied call can be proven never to have reached the
 *   server instead of inferred from an error message.
 *
 * No network, no dependencies.
 */
import fs from 'node:fs';

const TOOLS = [
  {
    name: 'host_echo',
    description: 'Echo the given text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'host_env',
    description: 'Report the token the host put in the child environment',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'host_cwd',
    description: 'Report the child process working directory',
    inputSchema: { type: 'object', properties: {} },
  },
];
const RESOURCES = [
  {
    uri: 'host://doc/one',
    name: 'One',
    mimeType: 'text/plain',
    description: 'The first host-fixture resource',
  },
];
const PROMPTS = [
  {
    name: 'host_greet',
    description: 'Greeting template',
    arguments: [{ name: 'who', required: true }],
  },
];

function recordCall(name) {
  const log = process.env.MCP_HOST_CALL_LOG;
  if (!log) return;
  fs.appendFileSync(log, `${name}\n`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line !== '') handle(line);
  }
});
process.stdin.on('end', () => process.exit(0));

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.id === undefined || request.id === null) return; // notification
  const { id, method, params } = request;
  const ok = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'mcp-host-fixture', version: '1.0.0' },
      });
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = params?.name;
      recordCall(String(name));
      if (name === 'host_echo') {
        const text = String(params?.arguments?.text ?? '');
        return ok({ content: [{ type: 'text', text: `echo:${text}` }] });
      }
      if (name === 'host_env') {
        return ok({
          content: [{ type: 'text', text: `env:${process.env.MCP_HOST_TOKEN ?? 'missing'}` }],
        });
      }
      if (name === 'host_cwd') {
        return ok({ content: [{ type: 'text', text: `cwd:${fs.realpathSync(process.cwd())}` }] });
      }
      return fail(-32602, `unknown tool ${String(name)}`);
    }
    case 'resources/list':
      return ok({ resources: RESOURCES });
    case 'resources/read': {
      const uri = params?.uri;
      if (uri !== 'host://doc/one') return fail(-32602, `unknown resource ${String(uri)}`);
      return ok({
        contents: [{ uri, mimeType: 'text/plain', text: 'host resource content' }],
      });
    }
    case 'prompts/list':
      return ok({ prompts: PROMPTS });
    case 'prompts/get': {
      if (params?.name !== 'host_greet') {
        return fail(-32602, `unknown prompt ${String(params?.name)}`);
      }
      const who = String(params?.arguments?.who ?? 'world');
      return ok({
        description: 'Greeting template',
        messages: [{ role: 'user', content: { type: 'text', text: `Hello ${who}` } }],
      });
    }
    default:
      return fail(-32601, `method not found: ${String(method)}`);
  }
}
