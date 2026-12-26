#!/usr/bin/env node
// Aggregate same-SHA repeat runs into bench/results/noise-band.json.
// Usage: node scripts/bench-noise.mjs <runLabel1> <runLabel2> [<runLabel3> ...]
// The selection threshold is the aggregate band: the largest pairwise gap in
// overall pass rate, plus the relative token-cost spread. Only the standalone
// per-task regression gate uses maxDropPerTask, never the aggregate RSI gate.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { noiseFromRates } from './rsi/lib/rule.mjs';
import { gateScores } from './lib/bench-summary.mjs';

const root = path.resolve(import.meta.dirname, '..');
const resultsRoot = path.join(root, 'bench', 'results');
const USAGE =
  'Usage: npm run bench:noise -- <label1> <label2> [...more]\n' +
  'Aggregates same-SHA repeat runs into bench/results/noise-band.json.\n' +
  'Emits maxAggregateSwing (max pairwise aggregate passRate gap), passRateStd,\n' +
  'and costSpread. maxDropPerTask applies to --baseline only.';

export function aggregateNoise(summaries, labels = []) {
  if (!Array.isArray(summaries) || summaries.length < 2) {
    throw new Error('need at least two summaries');
  }
  const first = summaries[0];
  const { meta } = first;
  if (
    !meta?.gitSha ||
    meta.gitSha === 'unknown' ||
    summaries.some((s) => s.meta?.gitSha !== meta.gitSha)
  )
    throw new Error('runs must share a known SHA');
  const tasks = first.perTask.map(({ task, tags }) => ({ id: task, tags }));
  const active = new Set(first.perTask.filter((t) => t.samples > 0).map((t) => t.task));
  const passRates = [];
  const tokenMeans = [];
  const detail = Object.create(null);
  for (const summary of summaries) {
    const scores = gateScores(summary, meta, tasks, active);
    if (scores.delivery.usageSamples !== scores.delivery.samples)
      throw new Error('each run needs complete token counts');
    let totalRate = 0;
    let tokens = 0;
    for (const t of scores.perTask) {
      if (!active.has(t.task)) continue;
      const rate = t.passes / t.scoredSamples;
      (detail[t.task] ??= { rates: [] }).rates.push(rate);
      totalRate += rate;
      tokens += t.meanTokensIn + t.meanTokensOut;
    }
    if (tokens <= 0) throw new Error('each run needs positive token usage');
    passRates.push(totalRate / active.size);
    tokenMeans.push(tokens / active.size);
  }
  let maxDropPerTask = 0;
  for (const item of Object.values(detail)) {
    const drop = Math.max(...item.rates) - Math.min(...item.rates);
    item.swing = Number(drop.toFixed(3));
    maxDropPerTask = Math.max(maxDropPerTask, drop);
  }
  const stats = noiseFromRates(passRates, tokenMeans);
  return {
    gitSha: meta.gitSha,
    model: meta.model,
    protocolId: meta.protocol.protocolId,
    temperature: meta.temperature,
    runs: labels,
    samplesPerRun: meta.samples,
    maxDropPerTask: Number(maxDropPerTask.toFixed(3)),
    maxAggregateSwing: stats.maxAggregateSwing,
    passRateStd: stats.passRateStd,
    costSpread: stats.costSpread,
    aggregate: { passRates, tokenMeans },
    perTask: detail,
  };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  const labels = argv;
  if (labels.length < 2) {
    console.error(USAGE);
    process.exit(2);
  }
  let out;
  try {
    const files = labels.map((label) =>
      fs.realpathSync(path.join(resultsRoot, label, 'summary.json'))
    );
    if (new Set(files).size !== files.length) throw new Error('need distinct benchmark runs');
    const summaries = files.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
    out = aggregateNoise(summaries, labels);
  } catch (error) {
    console.error(`[bench-noise] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  out.computedAt = new Date().toISOString();
  fs.mkdirSync(resultsRoot, { recursive: true });
  fs.writeFileSync(path.join(resultsRoot, 'noise-band.json'), JSON.stringify(out, null, 2));
  const swing = (out.maxAggregateSwing * 100).toFixed(1);
  const std = (out.passRateStd * 100).toFixed(1);
  const cost = (out.costSpread * 100).toFixed(1);
  console.log(`[bench-noise] aggregate band (max pairwise passRate): ${swing}%`);
  console.log(`[bench-noise] passRate sample std: ${std}%`);
  console.log(`[bench-noise] token cost spread: ${cost}%`);
  console.log(
    `[bench-noise] per-task max swing (--baseline): ${(out.maxDropPerTask * 100).toFixed(0)}%`
  );
  console.log(`[bench-noise] written: ${path.join(resultsRoot, 'noise-band.json')}`);
}

function isDirect() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirect()) main();
