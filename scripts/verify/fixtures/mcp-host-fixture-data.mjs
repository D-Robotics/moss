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
