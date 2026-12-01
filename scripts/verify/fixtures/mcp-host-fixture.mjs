#!/usr/bin/env node
/**
 * Minimal MCP stdio server for the SDK-host-API probe.
 *
 * It answers tools / resources / prompts over newline-delimited JSON-RPC and
 * exposes these signals the probe needs and a real server can prove:
 *
 * - `host_env` reports the child process's `MCP_HOST_TOKEN`, so a host
 *   credential resolver's `env` merge is observable in the tool result;
 * - `host_cwd` reports the realpath of the child's cwd, so the registry
 *   workspace / config `cwd` hand-off is observable;
 * - `host_structured` returns a text mirror plus a `structuredContent` JSON
 *   payload, so the probe can prove the registry no longer flattens it;
 * - `host_image` returns a text mirror plus a real `image` block, so the probe
 *   can prove the registry carries the base64 data and mimeType instead of a
 *   `[image: mime]` placeholder;
 * - `host_hidden` is a real server tool the registry's host visibility filter
 *   is expected to hide from every model-facing surface and refuse to resolve;
 * - every `tools/call` is appended to the file named by `MCP_HOST_CALL_LOG`
 *   (when set), so a denied call can be proven never to have reached the
 *   server instead of inferred from an error message.
 *
 * No network, no dependencies.
 */
import fs from 'node:fs';
import {
  HOST_FIXTURE_AUDIO_BASE64,
  HOST_FIXTURE_BINARY_BASE64,
  HOST_FIXTURE_IMAGE_BASE64,
  HOST_FIXTURE_STRUCTURED_CONTENT,
} from './mcp-host-fixture-data.mjs';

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
  {
    name: 'host_structured',
    description: 'Return a structuredContent payload with a text mirror',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'host_image',
    description: 'Return an image content block with a text mirror',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    // The registry's host visibility filter must hide this one from the
    // catalog/search/resolve surface and refuse its call; the fixture records
    // every call, so a refused tool is provably never reached.
    name: 'host_hidden',
    description: 'A server tool the host visibility filter hides',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'host_audio',
    description: 'Return an MCP audio content block',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'host_binary',
    description: 'Return an embedded non-image binary resource',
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
      if (name === 'host_structured') {
        // MCP 2026-07-28 lets a server send text content and structuredContent
        // together; a host registry that only reads `content` loses the JSON.
        return ok({
          content: [{ type: 'text', text: 'structured:ok' }],
          structuredContent: HOST_FIXTURE_STRUCTURED_CONTENT,
        });
      }
      if (name === 'host_image') {
        // A camera/screenshot tool: the picture is the result, the text is a
        // mirror. A registry that flattens blocks to text loses the pixels.
        return ok({
          content: [
            { type: 'text', text: 'image:ok' },
            { type: 'image', data: HOST_FIXTURE_IMAGE_BASE64, mimeType: 'image/png' },
          ],
        });
      }
      if (name === 'host_hidden') {
        return ok({ content: [{ type: 'text', text: 'hidden:reached' }] });
      }
      if (name === 'host_audio') {
        // A speech/TTS server: the bytes are the result, and the shared
        // ToolContentBlock contract has no audio member to carry them.
        return ok({
          content: [
            { type: 'text', text: 'audio:ok' },
            { type: 'audio', data: HOST_FIXTURE_AUDIO_BASE64, mimeType: 'audio/wav' },
          ],
        });
      }
      if (name === 'host_binary') {
        // A document server returning a non-image blob as an embedded resource.
        return ok({
          content: [
            { type: 'text', text: 'binary:ok' },
            {
              type: 'resource',
              resource: {
                uri: 'host://files/report.pdf',
                mimeType: 'application/pdf',
                blob: HOST_FIXTURE_BINARY_BASE64,
              },
            },
          ],
        });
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
