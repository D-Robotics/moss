#!/usr/bin/env node
/**
 * `web_fetch` host-port probe: extra request headers on every hop, the
 * private-network policy asked per hop (the redirect hop included) with the
 * addresses the hop would connect to, and the bounded `inspect` mode.
 *
 * One loopback HTTP server is the whole network: no DNS, no external host. The
 * checks assert on what the server actually received (headers, request order)
 * and on the tool's real results, so a port that is ignored cannot pass by
 * producing a plausible message.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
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

const PAGE_HTML = [
  '<!doctype html>',
  '<html><head><title>Probe page</title></head>',
  '<body><h1>Probe page</h1>',
  '<p>This local page is the body of the web_fetch host-port probe. It exists only for the offline checks.</p>',
  '<a href="/docs/one">Documentation one</a>',
  '<a href="/docs/two">Documentation two</a>',
  '<h2 id="section-one">Section one</h2>',
  '</body></html>',
].join('\n');

/** Every request the probe server receives, in order. */
const requests = [];
const server = http.createServer((request, response) => {
  requests.push({ url: request.url ?? '', headers: { ...request.headers } });
  const send = (status, type, body, headers = {}) => {
    response.writeHead(status, { 'content-type': type, ...headers });
    response.end(body);
  };
  if (request.url === '/page') return send(200, 'text/html; charset=utf-8', PAGE_HTML);
  if (request.url === '/example') return send(200, 'text/plain', 'Test Results: ❌ 1 FAILED');
  if (request.url === '/headers') {
    return send(
      200,
      'application/json',
      JSON.stringify({
        path: '/headers',
        acceptLanguage: request.headers['accept-language'] ?? null,
        userAgent: request.headers['user-agent'] ?? null,
      })
    );
  }
  if (request.url === '/redirect-page') return send(302, 'text/plain', '', { location: '/page' });
  if (request.url === '/redirect-private') {
    return send(302, 'text/plain', '', { location: `http://127.0.0.1:${port}/page` });
  }
  if (request.url === '/missing') {
    return send(404, 'text/html; charset=utf-8', PAGE_HTML);
  }
  return send(404, 'text/plain', 'not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address === 'object');
const port = address.port;
const base = `http://127.0.0.1:${port}`;

const requestsSince = (mark) => requests.slice(mark);
const ctx = { workspaceDir: root, sessionKey: 'web-fetch-probe' };

try {
  // -------------------------------------------------------------------------
  // 1. The private-network policy: asked per hop, with phase and addresses.
  // -------------------------------------------------------------------------
  await check('the default tool still refuses a private host', async () => {
    const tool = sdk.createWebFetchTool();
    await assert.rejects(
      () => tool.execute({ url: `${base}/page` }, ctx),
      /refused to connect to private host/,
      'the built-in SSRF rule is unchanged without a policy'
    );
  });

  await check('a private-network policy allows a hop the built-in rule refuses', async () => {
    const hops = [];
    const tool = sdk.createWebFetchTool({
      privateNetworkPolicy: (hop) => {
        hops.push(hop);
        return true;
      },
    });
    const mark = requests.length;
    const result = await tool.execute({ url: `${base}/page` }, ctx);
    assert.match(result, /Probe page/, 'the page body was fetched');
    assert.equal(requestsSince(mark).length, 1);
    assert.equal(hops.length, 1);
    assert.equal(hops[0].phase, 'request');
    assert.equal(hops[0].hostname, '127.0.0.1');
    assert.equal(hops[0].url, `${base}/page`);
    assert.deepEqual(hops[0].addresses, ['127.0.0.1'], 'the hop carries its resolved address');
  });

  await check(
    'the policy can refuse a hop, and an undefined answer falls back to the built-in rule',
    async () => {
      const refusing = sdk.createWebFetchTool({ privateNetworkPolicy: () => false });
      const mark = requests.length;
      await assert.rejects(
        () => refusing.execute({ url: `${base}/page` }, ctx),
        /host private-network policy refused/,
        'an explicit denial has its own reason'
      );
      assert.deepEqual(requestsSince(mark), [], 'a refused hop never reaches the server');

      const undecided = sdk.createWebFetchTool({ privateNetworkPolicy: () => undefined });
      await assert.rejects(
        () => undecided.execute({ url: `${base}/page` }, ctx),
        /refused to connect to private host/,
        'undefined keeps the built-in rule'
      );
      const open = sdk.createWebFetchTool({ blockPrivateNetwork: false });
      const opened = await open.execute({ url: `${base}/page` }, ctx);
      assert.match(opened, /Probe page/, 'blockPrivateNetwork:false still opens private hosts');
    }
  );

  await check('the redirect hop is decided by the same policy, and a denial stops it', async () => {
    const hops = [];
    const tool = sdk.createWebFetchTool({
      privateNetworkPolicy: (hop) => {
        hops.push(hop.phase);
        return hop.phase === 'request';
      },
    });
    const mark = requests.length;
    await assert.rejects(
      () => tool.execute({ url: `${base}/redirect-private` }, ctx),
      /host private-network policy refused the redirect/,
      'the redirect hop is re-checked with the same rule'
    );
    assert.deepEqual(hops, ['request', 'redirect'], 'both hops were asked');
    assert.deepEqual(
      requestsSince(mark).map((request) => request.url),
      ['/redirect-private'],
      'the refused redirect target was never fetched'
    );
  });

  // -------------------------------------------------------------------------
  // 2. Extra headers ride on every hop; the tool-owned values win.
  // -------------------------------------------------------------------------
  await check('host headers are sent on the request and on the redirect hop', async () => {
    const tool = sdk.createWebFetchTool({
      blockPrivateNetwork: false,
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });
    const mark = requests.length;
    const result = await tool.execute({ url: `${base}/redirect-page` }, ctx);
    assert.match(result, /Probe page/);
    const seen = requestsSince(mark);
    assert.deepEqual(
      seen.map((request) => request.url),
      ['/redirect-page', '/page']
    );
    for (const request of seen) {
      assert.equal(
        request.headers['accept-language'],
        'zh-CN,zh;q=0.9',
        `Accept-Language missing on ${request.url}`
      );
    }
  });

  await check(
    'host headers may be a function, and cannot override the tool User-Agent',
    async () => {
      let asked = 0;
      const tool = sdk.createWebFetchTool({
        blockPrivateNetwork: false,
        headers: () => {
          asked += 1;
          return { 'Accept-Language': 'en-US', 'User-Agent': 'host-override' };
        },
      });
      const mark = requests.length;
      const result = await tool.execute({ url: `${base}/headers` }, ctx);
      assert.match(result, /"acceptLanguage": "en-US"/, 'the JSON response mirrors the header');
      assert.equal(asked, 1, 'the header function is asked once per fetch');
      const [request] = requestsSince(mark);
      assert.equal(request.headers['accept-language'], 'en-US');
      assert.equal(
        request.headers['user-agent'],
        'moss/0.6',
        'the tool-owned User-Agent wins over a same-named port header'
      );
    }
  );
  // -------------------------------------------------------------------------
  // 3. Inspect mode: the source status plus bounded links/anchors, while read
  //    mode keeps its exact result shape.
  // -------------------------------------------------------------------------
  await check('inspect returns the source status and bounded links/anchors as JSON', async () => {
    const tool = sdk.createWebFetchTool({ blockPrivateNetwork: false });
    const report = JSON.parse(
      await tool.execute({ url: `${base}/redirect-page`, mode: 'inspect' }, ctx)
    );
    assert.equal(report.schema, 'moss.web.inspect.v1');
    assert.equal(report.requestedUrl, `${base}/redirect-page`);
    assert.equal(report.finalUrl, `${base}/page`);
    assert.equal(report.httpStatus, 200);
    assert.equal(report.httpOk, true);
    assert.equal(report.staticHtmlOnly, true);
    assert.equal(report.bodyTruncated, false);
    assert.deepEqual(
      report.links.map((link) => link.url),
      [`${base}/docs/one`, `${base}/docs/two`]
    );
    assert.deepEqual(
      report.links.map((link) => link.label),
      ['Documentation one', 'Documentation two']
    );
    assert.deepEqual(report.anchors, ['section-one']);
    assert.equal(report.linksTruncated, false);
    assert.equal(report.anchorsTruncated, false);
  });

  await check('inspect reports a non-2xx source status instead of a text error', async () => {
    const tool = sdk.createWebFetchTool({ blockPrivateNetwork: false });
    const report = JSON.parse(await tool.execute({ url: `${base}/missing`, mode: 'inspect' }, ctx));
    assert.equal(report.httpStatus, 404);
    assert.equal(report.httpOk, false);
    assert.equal(report.finalUrl, `${base}/missing`);
    assert.ok(Array.isArray(report.links), 'a missing page still answers with a JSON report');
  });

  await check('HTTP status determines a read failure, never the page body', async () => {
    const tool = sdk.createWebFetchTool({ blockPrivateNetwork: false });
    const missing = { url: `${base}/missing` };
    const error = await tool.executeStructured(missing, ctx);
    assert.equal(error.isError, true);
    let marked = false;
    const legacy = await tool.execute(missing, {
      ...ctx,
      markResultError: () => {
        marked = true;
      },
    });
    assert.equal(marked, true);
    assert.equal(error.content[0].text, legacy);
    const inspected = await tool.executeStructured({ ...missing, mode: 'inspect' }, ctx);
    assert.equal(inspected.isError, false);
    assert.equal(JSON.parse(inspected.content[0].text).httpStatus, 404);
    const page = await tool.executeStructured({ url: `${base}/example` }, ctx);
    assert.equal(page.isError, false);
    assert.match(page.content[0].text, /Test Results: ❌ 1 FAILED/);
  });

  await check('inspect keeps the link set inside max_chars and flags truncation', async () => {
    const tool = sdk.createWebFetchTool({ blockPrivateNetwork: false });
    const result = await tool.execute(
      { url: `${base}/page`, mode: 'inspect', max_chars: 400 },
      ctx
    );
    const report = JSON.parse(result);
    assert.ok(report.linksTruncated || report.anchorsTruncated, 'a small budget truncates');
    assert.ok(
      result.length <= 400 + 160,
      `inspect output stays near the budget, got ${result.length} characters`
    );
  });

  await check('read mode is unchanged: same text extract and header shape', async () => {
    const tool = sdk.createWebFetchTool({ blockPrivateNetwork: false });
    const result = await tool.execute({ url: `${base}/page` }, ctx);
    assert.match(result, /^web_fetch_ok:/);
    assert.match(result, /BEGIN UNTRUSTED WEB CONTENT/);
    assert.doesNotMatch(result, /moss\.web\.inspect\.v1/, 'no JSON report in read mode');
  });
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

for (const line of checks) console.log(`[web-fetch] ${line}`);
const failed = checks.filter((line) => line.startsWith('FAIL'));
if (failed.length > 0) {
  console.error(`[web-fetch] ${failed.length}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`[web-fetch] ${checks.length} checks passed`);
