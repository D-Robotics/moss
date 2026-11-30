#!/usr/bin/env node
/**
 * The model catalog snapshot fills three gaps, and only those.
 *
 * Moss probes a context window live or assumes one, prices from a hand-kept
 * table, and switches image input for every model at once. pi's catalog has
 * the fact per model. This probe pins the order the design promises:
 *
 *   user override  >  live provider probe  >  dated catalog snapshot  >  assumption
 *
 * and that nothing is invented for a provider or host the catalog does not
 * cover (`qwen`, an `openai-compatible` gateway).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
// cli/config.js reads the user's configuration when it loads; keep it out of this probe.
process.env.MOSS_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-model-metadata-cfg-'));
process.env.MOSS_NO_RDK_DOCS = '1';
const load = (file) => import(pathToFileURL(path.join(root, 'dist', file)).href);
const startedAt = Date.now();
let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[model-metadata] ok ${name}`);
};

const { lookupModelMetadata, catalogContextWindow, isDatedRelease } =
  await load('cli/model-metadata.js');
const { MODEL_CATALOG, CATALOG_SNAPSHOT_DATE } = await load('cli/model-catalog-snapshot.js');
const { resolveContextTokensForModel } = await load('cli/model-catalog.js');
const { quoteUsage } = await load('cli/model-pricing.js');
const { resolveCliConfig } = await load('cli/config.js');

// 0. The snapshot is whole and says where it came from.
assert.match(CATALOG_SNAPSHOT_DATE, /^\d{4}-\d{2}-\d{2}$/);
let rows = 0;
for (const [provider, models] of Object.entries(MODEL_CATALOG)) {
  assert.ok(
    ['anthropic', 'deepseek', 'openai'].includes(provider),
    `unexpected provider ${provider}`
  );
  for (const [id, row] of Object.entries(models)) {
    rows += 1;
    assert.equal(row.length, 8, `${provider}/${id} row shape`);
    assert.ok(row[1].includes('text'), `${provider}/${id} input`);
    for (const cost of row.slice(2, 6))
      assert.ok(Number.isFinite(cost) && cost >= 0, `${provider}/${id} cost`);
    assert.ok(Number.isInteger(row[6]) && row[6] > 0, `${provider}/${id} contextWindow`);
    assert.ok(Number.isInteger(row[7]) && row[7] > 0, `${provider}/${id} maxTokens`);
  }
}
assert.ok(rows >= 50, `only ${rows} models in the snapshot`);
ok(
  `${rows} models over ${Object.keys(MODEL_CATALOG).length} providers, every row whole, snapshot ${CATALOG_SNAPSHOT_DATE}`
);

// 1. Lookup rules.
assert.equal(lookupModelMetadata('openai', 'GPT-4o')?.contextWindow, 128000);
assert.equal(lookupModelMetadata('openai', 'gpt-4o-2024-05-13')?.catalogId, 'gpt-4o');
assert.equal(lookupModelMetadata('openai', 'gpt-4o-2024-05-13')?.contextWindow, 128000);
assert.ok(
  isDatedRelease('gpt-4o-2024-05-13', 'gpt-4o') && !isDatedRelease('gpt-4o-mini', 'gpt-4o')
);
assert.equal(lookupModelMetadata('openai', 'gpt-4o-mini')?.catalogId, 'gpt-4o-mini');
assert.equal(lookupModelMetadata('qwen', 'qwen3.6-plus'), undefined);
assert.equal(lookupModelMetadata('openai-compatible', 'gpt-4o'), undefined);
assert.equal(lookupModelMetadata(undefined, 'gpt-4o'), undefined);
assert.equal(lookupModelMetadata('openai', 'no-such-model'), undefined);
ok(
  'lookup: exact, case-insensitive, dated release to its base, nothing for qwen, a gateway or an unknown id'
);

// 2. Context window: the order.
const failing = async () => {
  throw new Error('offline');
};
const gpt4o = await resolveContextTokensForModel({
  model: 'gpt-4o',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'k',
  fetchImpl: failing,
});
assert.deepEqual(gpt4o, { contextTokens: 128000, source: 'catalog' });
const unknown = await resolveContextTokensForModel({
  model: 'no-such-model',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'k',
  fetchImpl: failing,
});
assert.equal(unknown.source, 'unprobed');
assert.equal(unknown.contextTokens, 1000000);
const live = await resolveContextTokensForModel({
  model: 'gpt-4o',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'k',
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({ data: [{ id: 'gpt-4o', context_length: 333000 }] }),
  }),
});
assert.deepEqual(live, { contextTokens: 333000, source: 'provider-api' });
const pinned = await resolveContextTokensForModel({
  model: 'gpt-4o',
  provider: 'openai',
  explicitOverride: 50000,
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'k',
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({ data: [{ id: 'gpt-4o', context_length: 333000 }] }),
  }),
});
assert.deepEqual(pinned, { contextTokens: 50000, source: 'user-override' });
assert.equal(catalogContextWindow('qwen', 'qwen3.6-plus'), undefined);
ok(
  'context window: override beats the live probe, the live probe beats the catalog, the catalog beats the 1M assumption'
);

// 3. Prices: the hand table first, then the catalog on the official host, never on a gateway.
const slice = (model, tokens = 1_000_000) => ({
  model,
  inputTokens: tokens,
  outputTokens: 0,
  cachedTokens: 0,
});
const catalogPriced = quoteUsage([slice('gpt-5-pro')], { baseUrl: 'https://api.openai.com/v1' });
assert.equal(catalogPriced.amount, 15);
assert.equal(catalogPriced.source, 'builtin');
assert.equal(catalogPriced.rateNote?.en, 'pi model catalog snapshot (models.dev)');
assert.equal(
  catalogPriced.checkedOn,
  CATALOG_SNAPSHOT_DATE,
  'the checked date is the snapshot date'
);
const handKept = quoteUsage([slice('gpt-4o')], { baseUrl: 'https://api.openai.com/v1' });
assert.equal(handKept.amount, 2.5);
assert.equal(handKept.rateNote?.en, 'standard short-context');
const gateway = quoteUsage([slice('gpt-5-pro')], { baseUrl: 'https://ai-api.d-robotics.cc/v1' });
assert.equal(gateway.amount, null);
assert.equal(gateway.unknownModel, 'gpt-5-pro');
const dated = quoteUsage([slice('gpt-4o-2024-05-13')], { baseUrl: 'https://api.openai.com/v1' });
assert.equal(dated.amount, 5, 'the hand table keeps its own row for the dated release');
ok(
  'prices: hand table wins where it has a row, the catalog prices gpt-5-pro on api.openai.com only, gateways stay unpriced'
);

// 4. resolveCliConfig is where a run gets its window and its image default.
const resolve = (configFile, env = {}) => resolveCliConfig({ ...env }, configFile, {});
const gpt = resolve({ provider: 'openai', model: 'gpt-4o', apiKey: 'k' });
assert.equal(gpt.contextTokens, 128000);
assert.equal(gpt.contextTokensSource, 'catalog');
assert.equal(gpt.supportsImages, true);
assert.equal(gpt.supportsImagesSource, 'catalog');
const pro = resolve({ provider: 'deepseek', model: 'deepseek-v4-pro', apiKey: 'k' });
assert.equal(pro.supportsImages, false, 'deepseek-v4-pro takes text only');
assert.equal(pro.supportsImagesSource, 'catalog');
const local = resolve({
  provider: 'openai-compatible',
  model: 'my-local-model',
  baseUrl: 'http://127.0.0.1:9/v1',
});
assert.equal(local.contextTokens, 1000000);
assert.equal(local.contextTokensSource, 'unprobed');
assert.equal(local.supportsImages, true, 'unknown models keep the old default');
assert.equal(local.supportsImagesSource, 'default');
const pinnedInFile = resolve({
  provider: 'openai',
  model: 'gpt-4o',
  apiKey: 'k',
  agent: { contextTokens: 50000, supportsImages: false },
});
assert.equal(pinnedInFile.contextTokens, 50000);
assert.equal(pinnedInFile.contextTokensSource, 'config');
assert.equal(pinnedInFile.supportsImages, false);
assert.equal(pinnedInFile.supportsImagesSource, 'config');
const pinnedInEnv = resolve(
  { provider: 'openai', model: 'gpt-4o', apiKey: 'k' },
  { MOSS_CONTEXT_TOKENS: '77000' }
);
assert.equal(pinnedInEnv.contextTokens, 77000);
assert.equal(pinnedInEnv.contextTokensSource, 'MOSS_CONTEXT_TOKENS');
ok(
  "resolveCliConfig: the user's settings win, then the catalog names the window and the image default, unknown models keep the assumption"
);

console.log(`[model-metadata] ${checks} checks passed in ${Date.now() - startedAt}ms`);
