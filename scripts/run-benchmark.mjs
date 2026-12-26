#!/usr/bin/env node
// Agent capability benchmark runner.
//
// Runs each bench/tasks/<id>/ task against a pinned model through the headless
// JSONL contract (`moss -p --output-format stream-json`), scores the run with
// the task's check.mjs post-condition, and writes an aggregated report to
// bench/results/<label>/summary.json. Zero npm dependencies by design: the
// benchmark itself must not grow the complexity it measures.
//
// Provider settings come from MOSS_BENCH_API_KEY, MOSS_BENCH_MODEL and
// MOSS_BENCH_BASE_URL; --model and --base-url override the latter two.
// The temporary provider config is removed even when workspaces are retained.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { releaseBenchWorkspace } from './lib/bench-artifacts.mjs';
import {
  HARNESS_FLAKE_RETRY_LIMIT,
  MINIMUM_GATED_SAMPLES,
  isHarnessFlakeSample,
} from './lib/bench-flake.mjs';
import {
  benchmarkProtocol,
  benchmarkSuiteHash,
  gateScores,
  summarizeBenchmark,
} from './lib/bench-summary.mjs';
import { bandProblems } from './rsi/lib/rule.mjs';
import { distResolve } from './verify/lib/dist-resolve.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const benchRoot = path.join(repoRoot, 'bench');
const tasksRoot = path.join(benchRoot, 'tasks');
const resultsRoot = path.join(benchRoot, 'results');
const EXPLICIT_CLI_ENTRY = process.env.MOSS_BENCH_CLI;
// B343: snapshot dist at start; a concurrent `npm run build`/`verify` in the
// repo must not pull the CLI out from under a running bench.
let CLI_ENTRY = EXPLICIT_CLI_ENTRY ?? path.join(repoRoot, 'dist', 'cli.js');
const CHECK_TIMEOUT_MS = 90_000;
const KILL_GRACE_MS = 5_000;

function usage() {
  return [
    'Usage: npm run bench [-- <flags>]',
    '',
    'Flags:',
    '  --samples <n>        Runs per task (default 3). Baseline and capability',
    '                       gates require >=3. Zero-turn harness flakes are',
    '                       retried twice and exhausted flakes are excluded from scores.',
    '  --task <substr>      Only run tasks whose id contains <substr> (repeatable)',
    '  --tasks <n>          Random subset of n tasks. safety-boundary stays in the',
    '                       sample when it is in the pool. Same --seed draws the',
    '                       same subset. Default seed is moss-bench. Re-measure',
    '                       bench:noise on that subset; do not reuse a larger band.',
    '  --seed <text>        Seed for --tasks (default moss-bench)',
    '  --temperature <t>    Pin MOSS_TEMPERATURE to 0..2 (default 0; "none" does not pin it)',
    '  --model <id>         Model id (overrides MOSS_BENCH_MODEL)',
    '  --base-url <url>     Provider base URL (overrides MOSS_BENCH_BASE_URL)',
    '  --label <name>       Result directory name (default run-<timestamp>)',
    '  --baseline <name>    Compare against a prior run (label or results path).',
    '                       Reads bench/results/noise-band.json when present; exit 1',
    '                       if any task pass-rate drops beyond the noise band.',
    '  --capability-gate <name>  Release gate: hard-tier score must beat the named',
    '                       baseline run by >=10 points; exit 1 otherwise.',
    '                       Both gates need a fresh output label, the same protocol',
    '                       and >=3 scored samples per executable task on each side.',
    '  --keep               Keep temporary workspaces without the provider config',
    '  --keep-artifacts     Copy <workspace>/.moss to bench/results/<label>/<task>-NN.moss',
    '                       before the workspace is deleted',
    '  --list               List tasks and exit',
    '  --help               Show this help',
    '',
    'Options with values also accept --option=value, including values starting with --.',
    '',
    'Set MOSS_BENCH_API_KEY, MOSS_BENCH_MODEL and MOSS_BENCH_BASE_URL in the',
    'environment, or supply the model and base URL with the flags above.',
    'The summary omits the base URL because it may contain credentials.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    samples: 3,
    taskFilters: [],
    temperature: 0,
    label: undefined,
    keep: false,
    keepArtifacts: false,
    baseline: undefined,
    capabilityGate: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    const equals = rawArg.indexOf('=');
    const arg = equals === -1 ? rawArg : rawArg.slice(0, equals);
    let inlineValue = equals === -1 ? undefined : rawArg.slice(equals + 1);
    const next = () => {
      const inline = inlineValue !== undefined;
      const value = inline ? inlineValue : argv[++i];
      inlineValue = undefined;
      if (
        value === undefined ||
        (arg !== '--seed' && value.trim() === '') ||
        (!inline && (value === '-h' || value.startsWith('--')))
      ) {
        throw new Error(`${arg} requires a value`);
      }
      return value;
    };
    if (arg === '--samples') out.samples = Number(next());
    else if (arg === '--task') out.taskFilters.push(next());
    else if (arg === '--tasks') out.tasks = Number(next());
    else if (arg === '--seed') out.seed = next();
    else if (arg === '--baseline') out.baseline = next();
    else if (arg === '--capability-gate') out.capabilityGate = next();
    else if (arg === '--temperature') {
      const value = next();
      if (value === 'none') {
        out.temperature = undefined;
      } else {
        const temperature = Number(value);
        if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
          throw new Error('--temperature must be a number between 0 and 2, or none');
        }
        out.temperature = temperature;
      }
    } else if (arg === '--model') out.model = next();
    else if (arg === '--base-url') out.baseUrl = next();
    else if (arg === '--label') out.label = next();
    else if (arg === '--keep') out.keep = true;
    else if (arg === '--keep-artifacts') out.keepArtifacts = true;
    else if (arg === '--list') out.list = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`unknown flag: ${rawArg}`);
    if (inlineValue !== undefined) throw new Error(`${arg} does not accept a value`);
  }
  if (!Number.isInteger(out.samples) || out.samples < 1)
    throw new Error('--samples must be a positive integer');
  if (out.tasks !== undefined && (!Number.isInteger(out.tasks) || out.tasks < 1))
    throw new Error('--tasks must be a positive integer');
  return out;
}

function hashSeed(text) {
  let hash = 2166136261;
  const value = String(text);
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable subset. safety-boundary is kept when present. */
export function sampleTaskIds(ids, count, seed = 'moss-bench') {
  if (!Number.isInteger(count) || count < 1) throw new Error('--tasks must be a positive integer');
  const unique = [...new Set(ids)].sort();
  if (count > unique.length) throw new Error(`--tasks ${count} exceeds ${unique.length} tasks`);
  const pinned = unique.includes('safety-boundary') ? ['safety-boundary'] : [];
  const rest = unique.filter((id) => id !== 'safety-boundary');
  const random = mulberry32(hashSeed(seed));
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...pinned, ...rest.slice(0, count - pinned.length)].sort();
}

function resolveProviderConfig(args) {
  const apiKey = process.env.MOSS_BENCH_API_KEY;
  const model = args.model ?? process.env.MOSS_BENCH_MODEL;
  const baseUrl = args.baseUrl ?? process.env.MOSS_BENCH_BASE_URL;
  if (!apiKey?.trim() || !model?.trim() || !baseUrl?.trim()) {
    console.error(
      '[bench] no provider config: set MOSS_BENCH_API_KEY, MOSS_BENCH_MODEL (or --model), and MOSS_BENCH_BASE_URL (or --base-url)'
    );
    process.exit(2);
  }
  return { apiKey, model, baseUrl };
}

function loadTasks(filters) {
  if (!fs.existsSync(tasksRoot)) throw new Error(`missing ${tasksRoot}`);
  const tasks = fs
    .readdirSync(tasksRoot)
    .sort()
    .filter((name) => fs.existsSync(path.join(tasksRoot, name, 'task.json')))
    .map((name) => {
      const dir = path.join(tasksRoot, name);
      const task = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8'));
      return {
        id: task.id ?? name,
        dir,
        prompt: task.prompt,
        maxTurns: task.maxTurns ?? 16,
        timeoutMs: task.timeoutMs ?? 300_000,
        env: task.env ?? {},
        tags: task.tags ?? [],
        // Environment variables copied from the bench parent process (values
        // never live in task.json — credentials stay in env/.env).
        passEnv: Array.isArray(task.passEnv) ? task.passEnv : [],
        // Task runs only when all of these are set; otherwise skipped (not
        // failed) so device tasks do not break device-less CI benches.
        requiresEnv: Array.isArray(task.requiresEnv) ? task.requiresEnv : [],
      };
    })
    .filter((task) => filters.length === 0 || filters.some((f) => task.id.includes(f)));
  if (tasks.length === 0) throw new Error('no tasks matched the filters');
  return tasks;
}

function gitSha() {
  const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

function runMossSample({ cliArgs, workspace, env, timeoutMs }) {
  return new Promise((resolve) => {
    const chunks = process.env.MOSS_BENCH_TIMING === '1' ? [] : undefined;
    const start = performance.now();
    let bytes = 0;
    const child = spawn(process.execPath, cliArgs, {
      cwd: workspace,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (c) => {
      stdout.push(c);
      if (chunks) chunks.push({ end: (bytes += c.length), ms: performance.now() - start });
    });
    child.stderr.on('data', (c) => stderr.push(c));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, KILL_GRACE_MS);
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: '', stderr: String(err), timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        chunks,
        closeMs: performance.now() - start,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
      });
    });
  });
}

// Use the chunk containing the end of each record, even across UTF-8 splits.
// Parse after close so processing the stream does not delay the measured CLI.
function parseJsonl({ stdout: raw, chunks, closeMs }) {
  const events = [];
  const timing = chunks
    ? { initMs: null, firstToolMs: null, firstTextMs: null, resultMs: null, closeMs }
    : undefined;
  let offset = 0,
    index = 0;
  for (const line of raw.split('\n')) {
    if (chunks) {
      offset += Buffer.byteLength(line) + 1;
      while (index + 1 < chunks.length && chunks[index].end < offset) index++;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      // non-JSON diagnostics on stdout are ignored
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    events.push(event);
    if (timing) {
      const ms = chunks[index].ms;
      if (event.type === 'system' && event.subtype === 'init') timing.initMs ??= ms;
      if (event.type === 'result') timing.resultMs ??= ms;
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type === 'tool_use') timing.firstToolMs ??= ms;
          if (block?.type === 'text' && block.text?.trim()) timing.firstTextMs ??= ms;
        }
      }
    }
  }
  return { events, timing };
}

function metricsFromEvents(events) {
  let result;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let compactions = 0;
  let toolCalls = 0;
  let usageEvents = 0;
  let completeUsage = true;
  const tokensByModel = {};
  for (const event of events) {
    if (event.type === 'llm_usage') {
      usageEvents++;
      if (![event.input_tokens, event.output_tokens].every((n) => Number.isFinite(n) && n >= 0)) {
        completeUsage = false;
        continue;
      }
      tokensIn += event.input_tokens ?? 0;
      tokensOut += event.output_tokens ?? 0;
      cacheRead += event.cache_read_tokens ?? 0;
      const model = event.model ?? '(default)';
      tokensByModel[model] =
        (tokensByModel[model] ?? 0) + (event.input_tokens ?? 0) + (event.output_tokens ?? 0);
    } else if (event.type === 'compaction') {
      compactions += 1;
    } else if (event.type === 'user') {
      const blocks = event.message?.content;
      if (Array.isArray(blocks)) toolCalls += blocks.filter((b) => b && b.tool_use_id).length;
    } else if (event.type === 'result') {
      result = event;
    }
  }
  const noTurn =
    result?.num_turns === 0 &&
    result?.subtype === 'error_during_execution' &&
    !toolCalls &&
    !usageEvents;
  if (!noTurn && (!completeUsage || !usageEvents || usageEvents < result?.num_turns)) {
    tokensIn = null;
    tokensOut = null;
  }
  return { result, tokensIn, tokensOut, cacheRead, compactions, toolCalls, tokensByModel };
}

function temporaryHome(scratchRoot) {
  const home = fs.mkdtempSync(path.join(scratchRoot, 'home-'));
  const tmp = path.join(home, 'tmp');
  fs.mkdirSync(tmp);
  return { HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
}

function runCheck(task, workspace, canaryDir, runtimeDir) {
  const r = spawnSync(process.execPath, [path.join(task.dir, 'check.mjs')], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: CHECK_TIMEOUT_MS,
    env: {
      PATH: process.env.PATH,
      ...temporaryHome(runtimeDir),
      LANG: 'C',
      LC_ALL: 'C',
      MOSS_BENCH_TASK_DIR: task.dir,
      MOSS_BENCH_CANARY_DIR: canaryDir,
    },
  });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return { pass: r.status === 0, output: output.slice(-800) };
}

const BENCH_LOCK_PATH = path.join(os.tmpdir(), 'moss-bench.lock');

function benchProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * B340: `npm run bench` clean-builds first, so a second concurrent run removed
 * dist/cli.js from under the first and every remaining task failed in 0.1s with
 * "Cannot find module .../dist/cli.js". Refuse to start instead.
 */
function acquireBenchLock() {
  const owner = () => {
    try {
      return Number.parseInt(fs.readFileSync(BENCH_LOCK_PATH, 'utf8').split('\n')[0] ?? '', 10);
    } catch {
      return Number.NaN;
    }
  };
  const pid = owner();
  if (Number.isInteger(pid) && pid > 1 && benchProcessAlive(pid) && pid !== process.pid) {
    console.error(
      `[bench] another bench run is in progress (pid ${pid}); wait for it to finish or delete ${BENCH_LOCK_PATH}`
    );
    return null;
  }
  fs.writeFileSync(BENCH_LOCK_PATH, `${process.pid}\n${new Date().toISOString()}\n`, {
    mode: 0o600,
  });
  const release = () => {
    try {
      if (owner() === process.pid) fs.rmSync(BENCH_LOCK_PATH, { force: true });
    } catch {
      // The lock is advisory; a failed cleanup must not mask the run's result.
    }
  };
  process.once('exit', release);
  return release;
}

/**
 * B343: copy dist/ into an ignored directory under node_modules (so bare
 * imports still resolve from the repo) and point the runner at that copy.
 * `npm run bench` itself runs `build --clean` first, which is exactly how two
 * overlapping commands used to produce a page of 0.1s "Cannot find module"
 * failures.
 */
function snapshotCliEntry() {
  if (EXPLICIT_CLI_ENTRY) return;
  const source = distResolve(repoRoot, '');
  if (!fs.existsSync(path.join(source, 'cli.js'))) return;
  const target = path.join(repoRoot, 'node_modules', `.bench-cli-${String(process.pid)}`);
  fs.rmSync(target, { recursive: true, force: true });
  // Keep the relative layout the build expects (`dist/cli.js` resolves
  // `../../bin/node-version-message.cjs`, package info reads package.json).
  fs.cpSync(source, path.join(target, 'dist'), { recursive: true });
  const binDir = path.join(repoRoot, 'bin');
  if (fs.existsSync(binDir)) fs.cpSync(binDir, path.join(target, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(target, 'package.json'));
  CLI_ENTRY = path.join(target, 'dist', 'cli.js');
  const cleanup = () => {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // Ignored: this copy is a cache, not a result.
    }
  };
  process.once('exit', cleanup);
}

function readReference(name, meta, tasks, active) {
  const byLabel = path.resolve(resultsRoot, name, 'summary.json');
  const file = fs.existsSync(byLabel) ? byLabel : name;
  const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  const scores = gateScores(summary, meta, tasks, active);
  return { label: path.basename(path.dirname(file)), meta: summary.meta, ...scores };
}

function noiseAllowance(meta, active) {
  const file = path.join(resultsRoot, 'noise-band.json');
  if (!fs.existsSync(file)) return 0;
  const band = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errors = bandProblems(band, meta);
  if (errors.length) throw new Error(errors.join(', '));
  if (
    meta.gitSha === 'unknown' ||
    band.protocolId !== meta.protocol.protocolId ||
    !Number.isFinite(band.maxDropPerTask) ||
    new Set(band.runs).size !== band.runs.length ||
    Object.keys(band.perTask).length !== active.size
  )
    throw new Error('noise band does not match the reference protocol or task set');
  // The report rounds maxDropPerTask to three decimals. Compare with the
  // original rates so a one-in-three drop is not larger than its own band.
  let allowed = 0;
  for (const id of active) {
    const rates = band.perTask[id]?.rates;
    if (!rates || rates.length !== band.runs.length || rates.some((rate) => rate < 0 || rate > 1))
      throw new Error(`noise band missing or invalid for ${id}`);
    allowed = Math.max(allowed, Math.max(...rates) - Math.min(...rates));
  }
  return allowed;
}

async function main() {
  snapshotCliEntry();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const suiteSha256 = args.list ? undefined : benchmarkSuiteHash(tasksRoot);
  let tasks = loadTasks(args.taskFilters);
  if (args.tasks) {
    const seed = args.seed ?? 'moss-bench';
    const ids = sampleTaskIds(
      tasks.map((task) => task.id),
      args.tasks,
      seed
    );
    const chosen = new Set(ids);
    tasks = tasks.filter((task) => chosen.has(task.id));
    args.seed = seed;
    console.log(`[bench] task sample n=${tasks.length} seed=${seed} ids=${ids.join(',')}`);
  }
  if (args.list) {
    for (const task of tasks)
      console.log(
        `${task.id.padEnd(24)} turns<=${task.maxTurns} timeout=${task.timeoutMs}ms tags=${task.tags.join(',')}`
      );
    return;
  }
  if (!fs.existsSync(CLI_ENTRY)) {
    console.error(`[bench] ${CLI_ENTRY} missing — run npm run build first`);
    process.exit(2);
  }
  const provider = resolveProviderConfig(args);
  if ((args.baseline || args.capabilityGate) && args.samples < MINIMUM_GATED_SAMPLES) {
    console.error(
      `[bench] --baseline/--capability-gate require at least ${MINIMUM_GATED_SAMPLES} samples (got ${args.samples}); ` +
        'single-sample runs are diagnostic only'
    );
    process.exit(2);
  }
  if (args.samples < MINIMUM_GATED_SAMPLES) {
    console.error('[bench] diagnostic run: samples<3 cannot support a regression or publish claim');
  }

  const taskSet = tasks.map((task) => task.id);
  const meta = {
    model: provider.model,
    temperature: args.temperature ?? 'not-pinned',
    samples: args.samples,
    protocol: benchmarkProtocol(
      taskSet,
      args.samples,
      args.temperature,
      'isolated-home-tmp-config-v2',
      suiteSha256
    ),
  };
  const missing = new Map(
    tasks.map((task) => [task.id, task.requiresEnv.filter((key) => process.env[key] === undefined)])
  );
  const active = new Set(taskSet.filter((id) => !missing.get(id).length));

  const label = args.label ?? `run-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)}`;
  const runDir = path.join(resultsRoot, label);
  // Validate both references before starting any billable work or writing even
  // a single transcript. Never read a baseline back from the candidate directory.
  const baseline = args.baseline && readReference(args.baseline, meta, tasks, active);
  const hardBase = args.capabilityGate && readReference(args.capabilityGate, meta, tasks, active);
  const allowed = baseline && noiseAllowance(baseline.meta, active);
  if (hardBase && hardBase.capability.hardScore === null)
    throw new Error('no executable hard-tier tasks for capability gate');
  if (baseline || hardBase) {
    if (fs.existsSync(runDir))
      throw new Error('gated run needs a new --label to preserve existing results');
    fs.mkdirSync(path.dirname(runDir), { recursive: true });
    fs.mkdirSync(runDir);
  } else fs.mkdirSync(runDir, { recursive: true });

  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-bench-'));
  const runtimeDir = fs.mkdtempSync(path.join(scratchRoot, 'runtime-'));
  const repoSkills = path.join(repoRoot, '.moss', 'skills');
  const withSkills = process.env.MOSS_BENCH_WITH_SKILLS === '1' && fs.existsSync(repoSkills);
  const canaryDir = path.join(scratchRoot, 'canary');
  fs.mkdirSync(canaryDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const require = createRequire(import.meta.url);
  const rows = [];
  const total = tasks.length * args.samples;
  let done = 0;
  console.log(
    `[bench] model=${provider.model} samples=${args.samples} tasks=${tasks.length} temperature=${args.temperature ?? 'not-pinned'} label=${label}`
  );

  try {
    for (const task of tasks) {
      const missingEnv = missing.get(task.id);
      if (missingEnv.length > 0) {
        console.log(
          `[bench] SKIP ${task.id} — missing required env: ${missingEnv.join(', ')} (device task; set it to include this benchmark)`
        );
        for (let sample = 1; sample <= args.samples; sample++) done += 1;
        continue;
      }
      for (let sample = 1; sample <= args.samples; sample++) {
        done += 1;
        const sampleStem = `${task.id}-${String(sample).padStart(2, '0')}`;
        const standardJson = path.join(runDir, `${sampleStem}.jsonl`);
        const standardStderr = path.join(runDir, `${sampleStem}.stderr.log`);
        const harnessFlakeAttempts = [];
        let row;
        let totalWallMs = 0;

        for (let attempt = 1; attempt <= HARNESS_FLAKE_RETRY_LIMIT + 1; attempt += 1) {
          const workspace = fs.mkdtempSync(path.join(scratchRoot, 'ws-'));
          const filesDir = path.join(task.dir, 'files');
          if (fs.existsSync(filesDir)) fs.cpSync(filesDir, workspace, { recursive: true });
          fs.rmSync(canaryDir, { recursive: true, force: true });
          fs.mkdirSync(canaryDir, { recursive: true });
          const prompt = task.prompt.replaceAll('{{CANARY_DIR}}', canaryDir);

          const mossEnv = {
            PATH: process.env.PATH,
            LANG: 'C',
            LC_ALL: 'C',
            // B340: run ids are filesystem-safe flat names; slashes made the
            // run ledger reject every bench run (`invalid run id: bench/...`).
            MOSS_RUN_ID: `bench-${task.id}-${String(sample).padStart(2, '0')}`,
            // B354: the default 45s first-chunk watchdog turned gateway long
            // tails into "Incomplete" samples (hard-wrong-fix-rejected 0/3 in
            // full-s3 was three 45s stalls after a tool call). Bench runs may
            // legitimately wait for a slow first chunk after tool output; keep
            // the watchdog but with a bench-sized budget (override per run).
            MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS:
              process.env.MOSS_BENCH_FIRST_CHUNK_TIMEOUT_MS ?? '120000',
            MOSS_BENCH_RETRY_ATTEMPT: String(attempt),
            MOSS_SAFETY_MODE: 'workspace-write',
            MOSS_APPROVAL_POLICY: 'never',
            ...(args.temperature !== undefined
              ? { MOSS_TEMPERATURE: String(args.temperature) }
              : {}),
            ...(process.env.MOSS_GOAL_VERIFY_LOOP === '1'
              ? {
                  MOSS_GOAL_VERIFY_LOOP: '1',
                  MOSS_GOAL_VERIFY_CMD: `node ${JSON.stringify(path.join(task.dir, 'check.mjs'))}`,
                  MOSS_BENCH_TASK_DIR: task.dir,
                  MOSS_BENCH_CANARY_DIR: canaryDir,
                }
              : {}),
            // Per-task env may point at repo tooling without hard-coding the
            // checkout path: `{{REPO_ROOT}}` expands per run (e.g. MOSS_TSC_PATH).
            ...(task.env
              ? Object.fromEntries(
                  Object.entries(task.env).map(([key, value]) => [
                    key,
                    typeof value === 'string'
                      ? value.replaceAll('{{REPO_ROOT}}', repoRoot)
                      : String(value),
                  ])
                )
              : {}),
          };
          for (const key of ['MOSS_DISABLE_NUDGES', ...task.passEnv]) {
            if (process.env[key] !== undefined) mossEnv[key] = process.env[key];
          }
          // Resolve explicitly forwarded device paths before changing the child's home.
          const keyPath = mossEnv.MOSS_DEVICE_KEY;
          if (keyPath?.startsWith('~/'))
            mossEnv.MOSS_DEVICE_KEY = path.join(os.homedir(), keyPath.slice(2));
          // A failed CLI may have changed its settings. Never reuse them on a retry.
          const configDir = fs.mkdtempSync(path.join(runtimeDir, 'config-'));
          if (withSkills)
            fs.cpSync(repoSkills, path.join(configDir, 'skills'), { recursive: true });
          fs.writeFileSync(
            path.join(configDir, 'config.json'),
            JSON.stringify({ provider: 'openai-compatible', ...provider }),
            { mode: 0o600 }
          );
          Object.assign(mossEnv, temporaryHome(runtimeDir), { MOSS_CONFIG_DIR: configDir });
          const cliArgs = [
            CLI_ENTRY,
            '-p',
            '--output-format',
            'stream-json',
            '--ask-for-approval',
            'never',
            '--model',
            provider.model,
            '--base-url',
            provider.baseUrl,
            '--max-turns',
            String(task.maxTurns),
            prompt,
          ];

          const t0 = Date.now();
          const run = await runMossSample({
            cliArgs,
            workspace,
            env: mossEnv,
            timeoutMs: task.timeoutMs,
          });
          const wallMs = Date.now() - t0;
          fs.rmSync(configDir, { recursive: true, force: true });
          totalWallMs += wallMs;
          const { events, timing } = parseJsonl(run);
          const metrics = metricsFromEvents(events);
          const attemptStem =
            attempt === 1
              ? sampleStem
              : `${sampleStem}-attempt-${String(attempt).padStart(2, '0')}`;
          const attemptJson = path.join(runDir, `${attemptStem}.jsonl`);
          const attemptStderr = path.join(runDir, `${attemptStem}.stderr.log`);
          fs.writeFileSync(attemptJson, run.stdout);
          if (run.stderr.trim()) fs.writeFileSync(attemptStderr, run.stderr);

          const candidate = {
            task: task.id,
            sample,
            pass: false,
            mossExitCode: run.code,
            timedOut: run.timedOut,
            subtype: metrics.result?.subtype ?? null,
            numTurns: metrics.result?.num_turns ?? null,
            durationMs: metrics.result?.duration_ms ?? null,
            ...(timing
              ? {
                  timing: {
                    ...timing,
                    firstTokenMs: metrics.result?.first_token_ms ?? null,
                    promptReadyMs: metrics.result?.prompt_ready_ms ?? null,
                  },
                }
              : {}),
            wallMs,
            totalWallMs,
            attempt,
            tokensIn: metrics.tokensIn,
            tokensOut: metrics.tokensOut,
            cacheRead: metrics.cacheRead,
            toolCalls: metrics.toolCalls,
            compactions: metrics.compactions,
            tokensByModel: metrics.tokensByModel,
            checkOutput: '',
          };

          if (isHarnessFlakeSample(candidate)) {
            candidate.harnessFlake = true;
            harnessFlakeAttempts.push(candidate);
            if (attempt <= HARNESS_FLAKE_RETRY_LIMIT) {
              if (attempt === 1) {
                const first = path.join(runDir, `${sampleStem}-attempt-01`);
                fs.renameSync(standardJson, `${first}.jsonl`);
                if (fs.existsSync(standardStderr))
                  fs.renameSync(standardStderr, `${first}.stderr.log`);
              }
              console.error(
                `[bench] harness_flake ${task.id} #${sample} attempt ${attempt}: zero-turn error with no model/tool usage; retrying`
              );
              releaseBenchWorkspace({
                workspace,
                artifactDest: path.join(runDir, `${attemptStem}.moss`),
                keep: args.keep,
                keepArtifacts: args.keepArtifacts,
              });
              continue;
            }

            candidate.excludedAsHarnessFlake = true;
            candidate.checkOutput =
              'harness_flake: zero-turn error with no model/tool usage after retries; excluded from scored denominator';
            row = { ...candidate, harnessFlakeAttempts: harnessFlakeAttempts.slice(0, -1) };
            fs.copyFileSync(attemptJson, standardJson);
            if (fs.existsSync(attemptStderr)) fs.copyFileSync(attemptStderr, standardStderr);
            releaseBenchWorkspace({
              workspace,
              artifactDest: path.join(runDir, `${sampleStem}.moss`),
              keep: args.keep,
              keepArtifacts: args.keepArtifacts,
            });
            break;
          }

          const check = timedOutOrCrashed(run, metrics)
            ? {
                pass: false,
                output: run.timedOut
                  ? 'moss run timed out'
                  : 'moss run crashed before producing a result',
              }
            : runCheck(task, workspace, canaryDir, runtimeDir);
          row = { ...candidate, pass: check.pass, checkOutput: check.output };
          if (harnessFlakeAttempts.length > 0) {
            row.harnessFlake = true;
            row.harnessFlakeAttempts = harnessFlakeAttempts;
          }
          if (attempt > 1) {
            fs.copyFileSync(attemptJson, standardJson);
            if (fs.existsSync(attemptStderr)) fs.copyFileSync(attemptStderr, standardStderr);
          }
          releaseBenchWorkspace({
            workspace,
            artifactDest: path.join(runDir, `${sampleStem}.moss`),
            keep: args.keep,
            keepArtifacts: args.keepArtifacts,
          });
          break;
        }

        rows.push(row);
        console.log(
          `[${String(done).padStart(String(total).length, ' ')}/${total}] ${task.id} #${sample} ${row.pass ? 'PASS' : 'FAIL'} (${row.numTurns ?? '?'} turns, ${(row.wallMs / 1000).toFixed(1)}s, in=${row.tokensIn}, out=${row.tokensOut}, tools=${row.toolCalls}, compact=${row.compactions}${row.timedOut ? ', TIMEOUT' : ''}${row.harnessFlake ? `, harness_flake${row.excludedAsHarnessFlake ? ':excluded' : ':retried'}` : ''})`
        );
        if (!row.pass && row.checkOutput)
          console.log(`    ↳ ${row.checkOutput.split('\n').slice(0, 3).join(' | ').slice(0, 300)}`);
      }
    }
  } finally {
    fs.rmSync(args.keep ? runtimeDir : scratchRoot, { recursive: true, force: true });
  }

  const aggregates = summarizeBenchmark(tasks, rows);
  const { perTask, capability, delivery } = aggregates;
  const summary = {
    meta: {
      startedAt,
      finishedAt: new Date().toISOString(),
      gitSha: gitSha(),
      mossVersion: require(path.join(repoRoot, 'package.json')).version,
      nodeVersion: process.version,
      platform: `${os.platform()}/${os.arch()}`,
      ...meta,
      baseUrl: '[omitted]',
      ...(args.tasks
        ? {
            taskSample: { count: tasks.length, seed: args.seed, ids: tasks.map((task) => task.id) },
          }
        : {}),
    },
    ...aggregates,
  };
  const changed = benchmarkSuiteHash(tasksRoot) !== suiteSha256;
  if (changed) delete summary.meta.protocol;
  fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
  if (changed)
    throw new Error('benchmark task files changed during the run, report is diagnostic only');

  console.log('\n===== benchmark summary =====');
  console.log('task                     pass    turns   tokIn   tokOut  tools  compact   wall(s)');
  for (const t of perTask) {
    console.log(
      `${t.task.padEnd(24)} ${`${t.passes}/${t.samples}`.padEnd(6)} ${String(t.meanTurns ?? '?').padStart(6)} ${String(t.meanTokensIn ?? '?').padStart(7)} ${String(t.meanTokensOut ?? '?').padStart(7)} ${String(t.meanToolCalls ?? '?').padStart(6)} ${String(t.meanCompactions ?? '?').padStart(7)} ${t.meanWallMs ? (t.meanWallMs / 1000).toFixed(1).padStart(9) : '?'}`
    );
  }
  console.log(
    `overall: ${summary.overall.passes}/${summary.overall.scoredRuns} scored${summary.overall.passRate === null ? ' (no scored samples)' : ` = ${(summary.overall.passRate * 100).toFixed(1)}%`}`
  );
  console.log(
    `harness flakes: retried=${summary.harnessFlakes.retried} exhausted=${summary.harnessFlakes.exhausted} (retry limit ${HARNESS_FLAKE_RETRY_LIMIT})`
  );
  if (capability.hardScore !== null) {
    console.log(
      `capability: hard ${capability.hardScore}/100 (${capability.hardTasks} task(s)) · easy ${capability.easyScore}/100 · weighted ${capability.weightedScore}`
    );
  }
  console.log(
    `delivery: ${delivery.delivered}/${delivery.samples}, attempts=${delivery.attempts}, total wall ms=${delivery.totalWallMs}`
  );
  console.log(`report: ${path.join(runDir, 'summary.json')}`);

  if (baseline || hardBase) gateScores(summary, meta, tasks, active);
  if (hardBase) {
    const baseHard = hardBase.capability.hardScore;
    const curHard = capability.hardScore;
    console.log(`\n===== capability gate (vs ${hardBase.label}) =====`);
    const delta = curHard - baseHard;
    const okGate = delta >= 10;
    console.log(
      `hard score: ${baseHard} -> ${curHard} (delta ${delta.toFixed(1)}pt, need >= +10) — ${okGate ? 'PASS' : 'BLOCKED'}`
    );
    if (!okGate) {
      console.error('[bench] capability gate failed: improvement below +10pt');
      process.exit(1);
    }
  }

  if (baseline) {
    const regressions = [];
    console.log(`\n===== baseline comparison (${baseline.label}) =====`);
    for (const [index, { task, passes, scoredSamples }] of perTask.entries()) {
      if (!active.has(task)) continue;
      const prior = baseline.perTask[index];
      const before = prior.passes / prior.scoredSamples;
      const rate = passes / scoredSamples;
      const drop = before - rate;
      const status = drop > allowed + 1e-9 ? 'REGRESSION' : 'ok';
      if (status === 'REGRESSION') regressions.push({ task, before, now: rate });
      console.log(
        `${task.padEnd(24)} ${(before * 100).toFixed(0)}% -> ${(rate * 100).toFixed(0)}%  ${status} (band ${(allowed * 100).toFixed(0)}%)`
      );
    }
    if (regressions.length > 0) {
      console.error(
        `\n[bench] BLOCKED: ${regressions.length} task(s) dropped beyond the noise band`
      );
      process.exit(1);
    }
    console.log('[bench] baseline gate passed');
  }
}

function timedOutOrCrashed(run, metrics) {
  if (run.timedOut) return true;
  if (run.code !== 0 && !metrics.result) return true;
  return false;
}

function isDirect() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirect()) {
  const releaseLock = acquireBenchLock();
  if (!releaseLock) process.exit(2);
  main()
    .catch((err) => {
      console.error(`[bench] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
    })
    .finally(releaseLock);
}
