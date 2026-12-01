/**
 * Result payloads shared by the host-API probe (`scripts/verify/mcp-host-api.mjs`)
 * and its stdio fixture, so the probe asserts the exact value the server sent
 * instead of a copy that could drift.
 */

/** One 1x1 transparent PNG: 70 bytes, PNG signature first. */
export const HOST_FIXTURE_IMAGE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** The `structuredContent` payload `host_structured` returns (MCP 2026-07-28 allows any JSON value). */
export const HOST_FIXTURE_STRUCTURED_CONTENT = {
  camera: 'x5',
  frames: 3,
  exposure: { seconds: 0.25, iso: 800 },
  tags: ['camera', 'screenshot'],
};

/** A tiny RIFF/WAVE header (44 bytes): `host_audio` returns it as an MCP audio block. */
export const HOST_FIXTURE_AUDIO_BASE64 = Buffer.from(
  [
    'RIFF',
    '\u0024\u0000\u0000\u0000',
    'WAVEfmt ',
    '\u0010\u0000\u0000\u0000',
    '\u0001\u0000\u0001\u0000',
    '\u0044\u00ac\u0000\u0000',
    '\u0088\u0058\u0001\u0000',
    '\u0002\u0000\u0010\u0000',
    'data',
    '\u0000\u0000\u0000\u0000',
  ].join(''),
  'latin1'
).toString('base64');

/** A non-text, non-image blob `host_binary` returns as an embedded resource. */
export const HOST_FIXTURE_BINARY_BASE64 = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
