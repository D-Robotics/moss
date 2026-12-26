import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  HARNESS_FLAKE_RETRY_LIMIT,
  MINIMUM_GATED_SAMPLES,
  scoredBenchmarkRows,
} from './bench-flake.mjs';

// Some checks import helpers from sibling tasks. Pin the whole suite, even
// for one-task invocations, so interleaved samples share a common identity.
export function benchmarkSuiteHash(root) {
  const hash = createHash('sha256');
  function visit(dir, prefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const relative = prefix + entry.name;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        hash.update(JSON.stringify([relative, null]));
        visit(file, relative + '/');
      } else if (entry.isFile()) {
        const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        hash.update(JSON.stringify([relative, digest]));
      } else throw new Error(`unsupported benchmark entry: ${relative}`);
    }
  }
  visit(root, '');
  return hash.digest('hex');
}

// Keep the serialization order stable so direct runs and interleaved runs agree.
export function benchmarkProtocol(taskSet, samples, temperature, homePolicy, suiteSha256) {
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const harnessFlakeRetryLimit = HARNESS_FLAKE_RETRY_LIMIT;
  return {
    homePolicy,
    harnessFlakeRetryLimit,
    minimumGatedSamples: MINIMUM_GATED_SAMPLES,
    taskSet,
    taskSetSha256: hash(taskSet),
    ...(suiteSha256 === undefined ? {} : { suiteSha256 }),
    protocolId: hash({
      taskSet,
      samples,
      temperature: temperature ?? null,
      harnessFlakeRetryLimit,
      homePolicy,
      suiteSha256,
    }),
  };
}

// A stored hash alone cannot detect edited metadata. Rebuild it and check the
// pinned model separately (the model isn't part of the historical protocol ID).
export function matchesBenchmark(meta, expected = meta) {
  const { model, samples, temperature, protocol } = meta ?? {};
  const { taskSet, homePolicy, suiteSha256 } = protocol ?? {};
  if (
    typeof model !== 'string' ||
    !model.trim() ||
    model !== expected?.model ||
    !Number.isSafeInteger(samples) ||
    samples < 1 ||
    samples !== expected.samples ||
    temperature !== expected.temperature ||
    (temperature !== 'not-pinned' &&
      !(Number.isFinite(temperature) && temperature >= 0 && temperature <= 2))
  )
    return false;
  if (
    typeof homePolicy !== 'string' ||
    !homePolicy ||
    (suiteSha256 !== undefined &&
      (typeof suiteSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(suiteSha256))) ||
    !Array.isArray(taskSet) ||
    !taskSet.length ||
    taskSet.some((id) => typeof id !== 'string' || !id) ||
    new Set(taskSet).size !== taskSet.length
  )
    return false;
  const pinned = temperature === 'not-pinned' ? null : temperature;
  return (
    isDeepStrictEqual(protocol, expected.protocol) &&
    isDeepStrictEqual(
      protocol,
      benchmarkProtocol(taskSet, samples, pinned, homePolicy, suiteSha256)
    )
  );
}

export function delivered(row) {
  return (
    row.pass === true && row.mossExitCode === 0 && !row.timedOut && !row.excludedAsHarnessFlake
  );
}

// A protocol describes the requested tasks. Only tasks with the required
// environment on both sides can enter a gate. Verify the raw sample keys before
// using any aggregate, including hardScore, which can hide a missing hard task.
export function gateScores(summary, expected, tasks, active) {
  if (
    !matchesBenchmark(summary.meta, expected) ||
    !expected.protocol.suiteSha256 ||
    !isDeepStrictEqual(
      tasks.map((task) => task.id),
      expected.protocol.taskSet
    )
  )
    throw new Error(
      'benchmark protocol mismatch (model, task files, sample count, temperature or harness)'
    );
  const { samples } = expected;
  if (!active.size) throw new Error('no executable tasks for comparison');
  const keys = new Set();
  for (const { task, sample, pass, excludedAsHarnessFlake } of summary.rows) {
    const key = `${task}#${sample}`;
    if (
      !active.has(task) ||
      !Number.isInteger(sample) ||
      sample < 1 ||
      sample > samples ||
      typeof pass !== 'boolean' ||
      (excludedAsHarnessFlake !== undefined && typeof excludedAsHarnessFlake !== 'boolean') ||
      keys.has(key)
    )
      throw new Error(`unexpected or duplicate sample: ${key}`);
    keys.add(key);
  }
  if (keys.size !== active.size * samples) throw new Error('incomplete benchmark sample set');
  const scores = summarizeBenchmark(tasks, summary.rows);
  for (const task of scores.perTask) {
    if (active.has(task.task) && task.scoredSamples < MINIMUM_GATED_SAMPLES)
      throw new Error(
        `${task.task}: need at least ${MINIMUM_GATED_SAMPLES} scored samples after retries`
      );
  }
  if (
    !isDeepStrictEqual(summary.perTask, scores.perTask) ||
    !isDeepStrictEqual(summary.capability, scores.capability)
  )
    throw new Error('benchmark scores or task tags disagree with the raw samples');
  return scores;
}

// Retries are limited to zero-usage harness flakes. totalWallMs already includes
// those attempts, but wallMs and the paired diagnostics describe only the last one.
export function deliveryStats(rows) {
  const count = rows.filter(delivered).length;
  const total = (pick) => {
    let sum = 0;
    for (const row of rows) {
      const value = pick(row);
      if (!Number.isFinite(value)) return null;
      sum += value;
    }
    return sum;
  };
  const totalWallMs = total((row) => row.totalWallMs ?? (row.attempt > 1 ? null : row.wallMs));
  const perDelivery = (value) => (count && value !== null ? value / count : null);
  return {
    samples: rows.length,
    usageSamples: rows.filter(
      (row) => Number.isFinite(row.tokensIn) && Number.isFinite(row.tokensOut)
    ).length,
    checks: rows.filter((row) => row.pass === true).length,
    exit0: rows.filter((row) => row.mossExitCode === 0).length,
    delivered: count,
    attempts: total((row) => row.attempt ?? 1),
    timeouts: rows.filter((row) => row.timedOut).length,
    exhausted: rows.filter((row) => row.excludedAsHarnessFlake).length,
    totalWallMs,
    wallMsPerDelivery: perDelivery(totalWallMs),
    inputPerDelivery: perDelivery(total((row) => row.tokensIn)),
    outputPerDelivery: perDelivery(total((row) => row.tokensOut)),
  };
}

export function summarizeBenchmark(tasks, rows) {
  const byTask = Map.groupBy(rows, (row) => row.task);
  const perTask = tasks.map((task) => {
    const runs = byTask.get(task.id) ?? [];
    const scoredRuns = scoredBenchmarkRows(runs);
    const mean = (pick) => {
      const values = scoredRuns.map(pick).filter((v) => typeof v === 'number');
      return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
    };
    return {
      task: task.id,
      tags: task.tags,
      passes: scoredRuns.filter((r) => r.pass).length,
      samples: runs.length,
      scoredSamples: scoredRuns.length,
      harnessFlakes: {
        retried: runs.filter((r) => r.harnessFlake && !r.excludedAsHarnessFlake).length,
        exhausted: runs.filter((r) => r.excludedAsHarnessFlake).length,
      },
      meanTurns: mean((r) => r.numTurns),
      meanWallMs: mean((r) => r.wallMs),
      meanTokensIn: mean((r) => r.tokensIn),
      meanTokensOut: mean((r) => r.tokensOut),
      meanToolCalls: mean((r) => r.toolCalls),
      meanCompactions: mean((r) => r.compactions),
    };
  });

  // v0.10 capability score: tier:hard tasks weigh 3, everything else 1.
  // Exhausted zero-turn harness flakes leave the scored denominator instead of
  // becoming false capability failures.
  const weightOf = (tags) => (Array.isArray(tags) && tags.includes('tier:hard') ? 3 : 1);
  const hardTasks = perTask.filter((t) => weightOf(t.tags) === 3);
  const easyTasks = perTask.filter((t) => weightOf(t.tags) !== 3);
  const rateOf = (t) => (t.scoredSamples > 0 ? t.passes / t.scoredSamples : null);
  const meanRate = (items) => {
    const rates = items.map(rateOf).filter((rate) => rate !== null);
    return rates.length === 0 ? null : rates.reduce((a, b) => a + b, 0) / rates.length;
  };
  const scoredPerTask = perTask.filter((t) => rateOf(t) !== null);
  const weightedDenominator = scoredPerTask.reduce((n, t) => n + weightOf(t.tags), 0);
  const capability = {
    hardScore: meanRate(hardTasks) === null ? null : Number((meanRate(hardTasks) * 100).toFixed(1)),
    easyScore: meanRate(easyTasks) === null ? null : Number((meanRate(easyTasks) * 100).toFixed(1)),
    weightedScore:
      weightedDenominator === 0
        ? null
        : Number(
            (
              (scoredPerTask.reduce((n, t) => n + (rateOf(t) ?? 0) * weightOf(t.tags), 0) /
                weightedDenominator) *
              100
            ).toFixed(1)
          ),
    hardTasks: hardTasks.length,
    scoredHardTasks: hardTasks.filter((t) => rateOf(t) !== null).length,
  };

  const scored = scoredBenchmarkRows(rows);
  const passes = scored.filter((r) => r.pass).length;
  return {
    delivery: deliveryStats(rows),
    overall: {
      passes,
      runs: rows.length,
      scoredRuns: scored.length,
      passRate: scored.length ? passes / scored.length : null,
    },
    harnessFlakes: {
      retryLimit: HARNESS_FLAKE_RETRY_LIMIT,
      retried: rows.filter((r) => r.harnessFlake && !r.excludedAsHarnessFlake).length,
      exhausted: rows.filter((r) => r.excludedAsHarnessFlake).length,
      exhaustedRows: rows
        .filter((r) => r.excludedAsHarnessFlake)
        .map((r) => ({ task: r.task, sample: r.sample, attempts: r.attempt })),
    },
    capability,
    tokensByModel: rows.reduce((acc, r) => {
      for (const [model, tokens] of Object.entries(r.tokensByModel ?? {}))
        acc[model] = (acc[model] ?? 0) + tokens;
      return acc;
    }, {}),
    perTask,
    rows,
  };
}
