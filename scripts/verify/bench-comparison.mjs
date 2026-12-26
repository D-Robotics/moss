#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureProcess } from './lib/proc.mjs';
import {
  benchmarkProtocol,
  benchmarkSuiteHash,
  summarizeBenchmark,
} from '../lib/bench-summary.mjs';
import { aggregateNoise } from '../bench-noise.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-score-')));
const script = path.resolve(import.meta.dirname, '../compare-bench-results.mjs');
const row = (sample, fields = {}) => ({
  task: 'edit',
  sample,
  pass: true,
  mossExitCode: 0,
  timedOut: false,
  wallMs: 1000,
  numTurns: 1,
  toolCalls: 1,
  tokensIn: 10,
  tokensOut: 3,
  cacheRead: 0,
  ...fields,
});
async function compare(control, head, status = 0) {
  for (const [label, rows] of Object.entries({ control, head })) {
    fs.mkdirSync(path.join(root, label), { recursive: true });
    fs.writeFileSync(path.join(root, label, 'summary.json'), JSON.stringify({ rows }));
  }
  const result = await captureProcess(process.execPath, [script, 'control', 'head'], {
    cwd: root,
    timeoutMs: 30000,
  });
  assert.equal(result.status, status, result.stderr);
  assert.doesNotMatch(result.stdout, /NaN|Infinity|undefined/);
  return result.stdout + result.stderr;
}

async function gates() {
  const tasks = [
    { id: 'gate-edit', tags: ['tier:hard'] },
    { id: 'gate-skip', tags: [], requiresEnv: ['MISSING_OFFLINE_FIXTURE'] },
  ];
  for (const task of tasks) {
    const dir = path.join(root, 'bench/tasks', task.id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ ...task, prompt: 'offline' }));
    fs.writeFileSync(
      path.join(dir, 'check.mjs'),
      "import fs from 'node:fs'; fs.accessSync('math.js');"
    );
  }
  const meta = {
    gitSha: '12345678',
    model: 'offline',
    temperature: 0,
    samples: 3,
    protocol: benchmarkProtocol(
      tasks.map((t) => t.id),
      3,
      0,
      'isolated-home-tmp-config-v2',
      benchmarkSuiteHash(path.join(root, 'bench/tasks'))
    ),
  };
  const rows = [1, 2, 3].map((sample) => row(sample, { task: 'gate-edit', pass: false }));
  const base = { meta, ...summarizeBenchmark(tasks, rows) };
  const four = {
    ...meta,
    samples: 4,
    protocol: benchmarkProtocol(
      meta.protocol.taskSet,
      4,
      0,
      meta.protocol.homePolicy,
      meta.protocol.suiteSha256
    ),
  };
  const exhaustedLast = row(4, {
    task: 'gate-edit',
    pass: false,
    excludedAsHarnessFlake: true,
    tokensIn: 0,
    tokensOut: 0,
  });
  const fourth = (pass) => ({
    meta: four,
    ...summarizeBenchmark(tasks, [{ ...rows[0], pass }, ...rows.slice(1), exhaustedLast]),
  });
  const measured = aggregateNoise([fourth(true), fourth(false)]);
  assert.deepEqual(measured.aggregate.passRates, [1 / 3, 0]);
  assert.equal(measured.maxDropPerTask, 0.333);
  const exhausted = rows.map((r) => ({ ...r, excludedAsHarnessFlake: true }));
  const dir = path.join(root, 'bench/results/reference');
  fs.mkdirSync(dir);
  const reference = path.join(dir, 'summary.json');
  const run = (label, ...args) =>
    captureProcess(
      process.execPath,
      ['scripts/run-benchmark.mjs', '--task', 'gate-', '--label', label, ...args],
      {
        cwd: root,
        timeoutMs: 30000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          MOSS_BENCH_CLI: path.join(root, 'fixture.mjs'),
          MOSS_BENCH_API_KEY: 'unused',
          MOSS_BENCH_MODEL: 'offline',
          MOSS_BENCH_BASE_URL: 'https://invalid.invalid',
        },
      }
    );
  const launches = () => fs.statSync(path.join(root, 'homes.jsonl')).size;
  const before = launches();
  for (const [label, report, gate] of [
    ['empty', { ...base, rows: [] }, '--baseline'],
    ['exhausted', { meta, ...summarizeBenchmark(tasks, exhausted) }, '--baseline'],
    ['duplicate', { ...base, rows: [rows[0], rows[0], rows[2]] }, '--baseline'],
    ['missing', { ...base, rows: rows.slice(1) }, '--capability-gate'],
    ['model', { ...base, meta: { ...meta, model: 'other' } }, '--capability-gate'],
    ['legacy', { ...base, meta: { ...meta, protocol: undefined } }, '--baseline'],
    ['stale', { ...base, capability: { ...base.capability, hardScore: 100 } }, '--capability-gate'],
    ['reference', base, '--baseline'],
  ]) {
    fs.writeFileSync(reference, JSON.stringify(report));
    const rejected = await run(label, gate, 'reference');
    assert.equal(rejected.status, 2, label + ' ' + rejected.stdout + rejected.stderr);
    assert.equal(launches(), before, 'invalid inputs must stop before CLI launch');
    assert.equal(fs.readFileSync(reference, 'utf8'), JSON.stringify(report));
  }
  const repeat = path.join(root, 'bench/results/repeat');
  fs.mkdirSync(repeat);
  const other = path.join(repeat, 'summary.json');
  const noise = () =>
    captureProcess(process.execPath, ['scripts/bench-noise.mjs', 'reference', 'repeat'], {
      cwd: root,
      timeoutMs: 30000,
    });
  fs.writeFileSync(
    other,
    JSON.stringify({
      ...base,
      meta: { ...meta, protocol: { ...meta.protocol, homePolicy: 'different' } },
    })
  );
  assert.equal((await noise()).status, 2);
  const bandFile = path.join(root, 'bench/results/noise-band.json');
  assert.equal(fs.existsSync(bandFile), false);
  fs.writeFileSync(
    other,
    JSON.stringify({
      ...base,
      ...summarizeBenchmark(tasks, [{ ...rows[0], pass: true }, ...rows.slice(1)]),
    })
  );
  const calibrated = await noise();
  assert.equal(calibrated.status, 0, calibrated.stderr);
  const band = JSON.parse(fs.readFileSync(bandFile, 'utf8'));
  assert.equal(band.maxDropPerTask, 0.333);
  assert.deepEqual(Object.keys(band.perTask), ['gate-edit']);
  for (const change of [{ model: 'other' }, { protocolId: 'other' }, { maxDropPerTask: 1 }]) {
    fs.writeFileSync(bandFile, JSON.stringify({ ...band, ...change }));
    const refused = await run('invalid-noise', '--baseline', 'reference');
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /noise band/);
    assert.equal(launches(), before);
  }
  fs.writeFileSync(bandFile, JSON.stringify(band));
  const valid = await run('candidate', '--baseline', 'reference', '--capability-gate', reference);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.match(valid.stdout, /baseline gate passed/);
  assert.match(valid.stdout, /hard score: 0 -> 100/);
  assert.match(valid.stdout, /SKIP gate-skip/);
  fs.rmSync(bandFile);
  const checksBefore = launches();
  fs.appendFileSync(
    path.join(root, 'bench/tasks/gate-edit/check.mjs'),
    '\nprocess.exitCode = 1;\n'
  );
  const changed = await run('new-check', '--baseline', 'reference');
  assert.equal(changed.status, 2, changed.stdout + changed.stderr);
  assert.equal(launches(), checksBefore);
  assert.match(changed.stderr, /protocol mismatch/);
  fs.writeFileSync(
    path.join(root, 'bench/tasks/gate-edit/check.mjs'),
    `
    import fs from 'node:fs';
    fs.appendFileSync(new URL('../gate-skip/task.json', import.meta.url), ' ');
  `
  );
  const drift = await run('changed-during-run', '--samples', '1');
  assert.equal(drift.status, 2, drift.stdout + drift.stderr);
  assert.match(drift.stderr, /changed during the run/);
  const diagnostic = JSON.parse(
    fs.readFileSync(path.join(root, 'bench/results/changed-during-run/summary.json'), 'utf8')
  );
  assert.equal(diagnostic.rows.length, 1);
  assert.equal(diagnostic.meta.protocol, undefined);
}

async function interleave() {
  const repo = path.resolve(import.meta.dirname, '../..');
  for (const file of [
    'package.json',
    'scripts/interleave-bench.mjs',
    'scripts/run-benchmark.mjs',
    'scripts/bench-noise.mjs',
    'scripts/rsi/lib/rule.mjs',
    'scripts/lib/bench-summary.mjs',
    'scripts/lib/bench-flake.mjs',
    'scripts/lib/bench-artifacts.mjs',
    'scripts/verify/lib/dist-resolve.mjs',
    'bench/tasks/single-edit',
  ])
    fs.cpSync(path.join(repo, file), path.join(root, file), { recursive: true });
  // No provider: an isolated CLI fixture fails before model usage, then passes the real task check.
  fs.writeFileSync(
    path.join(root, 'fixture.mjs'),
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import os from 'node:os';
    const home = os.homedir();
    const skill = path.join(process.env.MOSS_CONFIG_DIR, 'skills', 'probe', 'SKILL.md');
    fs.appendFileSync(path.join(import.meta.dirname, 'homes.jsonl'), JSON.stringify({
      home, profile:process.env.USERPROFILE, config:process.env.MOSS_CONFIG_DIR,
      temp: os.tmpdir(), tmp: process.env.TMP, winTemp: process.env.TEMP,
      tempExists: fs.existsSync(os.tmpdir()),
      carry: fs.existsSync(path.join(process.env.MOSS_CONFIG_DIR, 'previous-attempt')),
      exists: fs.existsSync(home), workspace:process.cwd(),
      configured: fs.existsSync(path.join(process.env.MOSS_CONFIG_DIR,'config.json')),
      hasSkill: fs.existsSync(skill),
      devicePathResolved: process.env.MOSS_DEVICE_KEY === path.join(import.meta.dirname,'device-fixture')
    })+'\\n');
    fs.writeFileSync(path.join(process.env.MOSS_CONFIG_DIR, 'previous-attempt'), 'fixture');
    if (fs.existsSync(skill)) {
      fs.unlinkSync(skill);
      fs.writeFileSync('fixture-config.txt', process.env.MOSS_CONFIG_DIR);
    }
    const first = process.env.MOSS_BENCH_RETRY_ATTEMPT === '1';
    if (!first) {
      fs.writeFileSync('math.js', 'export const clamp = (n,lo,hi) => Math.max(lo,Math.min(hi,n));');
      if(!process.argv[1].endsWith('silent.mjs')) console.log(JSON.stringify({type:'llm_usage',input_tokens:12,output_tokens:4}));
      console.log(JSON.stringify({type:'system',subtype:'init'}));
      console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'edit'}]}}));
      process.stdout.write('{"type":"assistant","message":{"content":[{"type":"text","text":"验');
      await new Promise(resolve => setTimeout(resolve,5));
      console.log('证"}]}}');
    }
    console.log(JSON.stringify({type:'result',subtype:first?'error_during_execution':'success',num_turns:first?0:1}));
    if (first) process.exitCode = 1;
  `
  );
  fs.copyFileSync(path.join(root, 'fixture.mjs'), path.join(root, 'silent.mjs'));
  const result = await captureProcess(
    process.execPath,
    [
      'scripts/interleave-bench.mjs',
      'fixture.mjs',
      'a',
      'silent.mjs',
      'b',
      '2',
      'merged',
      'single-edit',
    ],
    {
      cwd: root,
      timeoutMs: 30000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        MOSS_BENCH_API_KEY: 'unused',
        MOSS_BENCH_MODEL: 'offline',
        MOSS_BENCH_TIMING: '1',
        MOSS_BENCH_BASE_URL: 'https://invalid.invalid',
      },
    }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const read = (...parts) => JSON.parse(fs.readFileSync(path.join(root, ...parts), 'utf8'));
  const { ledger } = read('merged', 'ledger.json');
  assert.equal(ledger.length, 4);
  const homes = () =>
    fs.readFileSync(path.join(root, 'homes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const attempts = homes();
  assert.equal(attempts.length, 8);
  assert.equal(
    new Set(attempts.map((r) => r.home)).size,
    attempts.length,
    'each retry needs its own home'
  );
  assert.equal(
    attempts.filter((r) => r.carry).length,
    0,
    'a retry inherited the failed CLI configuration'
  );
  for (const key of ['temp', 'config'])
    assert.equal(new Set(attempts.map((r) => r[key])).size, attempts.length, key);
  for (const {
    home,
    profile,
    config,
    exists,
    workspace,
    temp,
    tmp,
    winTemp,
    tempExists,
  } of attempts) {
    assert.ok(tempExists);
    assert.equal(tmp, temp);
    assert.equal(winTemp, temp);
    assert.notEqual(temp, root);
    assert.equal(fs.existsSync(temp), false);
    assert.equal(fs.existsSync(config), false);
    assert.ok(exists);
    assert.notEqual(home, root);
    assert.notEqual(home, config);
    assert.notEqual(home, workspace);
    assert.equal(profile, home);
    assert.equal(fs.existsSync(home), false);
  }
  const probe = path.join(root, 'bench/tasks/home-probe');
  const skill = path.join(root, '.moss/skills/probe');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), 'offline fixture');
  fs.mkdirSync(probe);
  fs.writeFileSync(
    path.join(probe, 'task.json'),
    JSON.stringify({
      id: 'home-probe',
      prompt: 'Offline home check',
      passEnv: ['MOSS_DEVICE_KEY'],
    })
  );
  fs.writeFileSync(
    path.join(probe, 'check.mjs'),
    `
    import fs from 'node:fs';
    import os from 'node:os';
    if (fs.existsSync(fs.readFileSync('fixture-config.txt','utf8'))) throw new Error('CLI config still present at scoring');
    fs.writeFileSync('check-home.txt', os.homedir());
    fs.writeFileSync('check-temp.txt', os.tmpdir());
  `
  );
  const kept = await captureProcess(
    process.execPath,
    [
      'scripts/run-benchmark.mjs',
      '--task',
      'home-probe',
      '--samples',
      '1',
      '--label',
      'retained',
      '--keep',
    ],
    {
      cwd: root,
      timeoutMs: 30000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        MOSS_BENCH_CLI: path.join(root, 'fixture.mjs'),
        MOSS_BENCH_WITH_SKILLS: '1',
        MOSS_DEVICE_KEY: '~/device-fixture',
        MOSS_BENCH_API_KEY: 'unused',
        MOSS_BENCH_MODEL: 'offline',
        MOSS_BENCH_BASE_URL: 'https://invalid.invalid',
      },
    }
  );
  assert.equal(kept.status, 0, kept.stderr);
  const last = homes().at(-1);
  assert.equal(last.configured, true);
  assert.ok(
    homes()
      .slice(-2)
      .every((r) => r.hasSkill)
  );
  assert.equal(read('bench/results/retained/summary.json').delivery.delivered, 1);
  assert.equal(last.devicePathResolved, true);
  const checkHome = fs.readFileSync(path.join(last.workspace, 'check-home.txt'), 'utf8');
  const checkTemp = fs.readFileSync(path.join(last.workspace, 'check-temp.txt'), 'utf8');
  assert.notEqual(checkTemp, root);
  assert.notEqual(checkTemp, last.temp);
  for (const file of [last.temp, last.home, checkHome, checkTemp, last.config])
    assert.equal(
      fs.existsSync(file),
      false,
      '--keep retains only workspaces and benchmark artifacts'
    );
  assert.notEqual(checkHome, root);
  assert.notEqual(checkHome, last.home);
  assert.equal(
    read('bench/results/retained/summary.json').meta.protocol.homePolicy,
    'isolated-home-tmp-config-v2'
  );
  assert.ok(fs.existsSync(last.workspace));
  assert.equal(fs.existsSync(path.join(last.config, 'config.json')), false);
  for (const arm of ['a', 'b']) {
    const merged = read('merged', arm, 'summary.json');
    const single = read(
      'bench/results',
      ledger.find((entry) => entry.arm === arm).label,
      'summary.json'
    );
    assert.equal(merged.meta.protocol?.homePolicy, single.meta.protocol.homePolicy);
    assert.equal(merged.meta.protocol.suiteSha256, single.meta.protocol.suiteSha256);
    assert.match(merged.meta.protocol.suiteSha256, /^[a-f0-9]{64}$/);
    assert.notEqual(merged.meta.protocol.protocolId, single.meta.protocol.protocolId);
    assert.equal(
      merged.meta.protocol.protocolId,
      read('merged', 'a', 'summary.json').meta.protocol.protocolId
    );
    assert.equal(merged.overall.runs, 2);
    assert.equal(merged.delivery.delivered, 2);
    assert.equal(merged.delivery.attempts, 4);
    assert.equal(merged.delivery.inputPerDelivery, arm === 'a' ? 12 : null);
    assert.equal(merged.delivery.usageSamples, arm === 'a' ? 2 : 0);
    assert.deepEqual(
      merged.rows,
      ledger.filter((entry) => entry.arm === arm).map((entry) => entry.row)
    );
  }
  for (const { arm, label, row, sample } of ledger) {
    const dir = path.join('bench/results', label);
    assert.deepEqual(row, { ...read(dir, 'summary.json').rows[0], sample });
    assert.equal(read(dir, 'single-edit-01-attempt-01.jsonl').num_turns, 0);
    assert.equal(row.totalWallMs, row.wallMs + row.harnessFlakeAttempts[0].wallMs);
    const raw = fs.readFileSync(path.join(root, dir, 'single-edit-01-attempt-02.jsonl'), 'utf8');
    assert.equal(raw, fs.readFileSync(path.join(root, dir, 'single-edit-01.jsonl'), 'utf8'));
    assert.equal(row.tokensIn, arm === 'a' ? JSON.parse(raw.split('\n')[0]).input_tokens : null);
    const t = row.timing;
    assert.ok(t.initMs >= 0 && t.firstToolMs >= t.initMs && t.firstTextMs >= t.firstToolMs);
    assert.ok(t.resultMs >= t.firstTextMs && t.closeMs >= t.resultMs);
    assert.equal(row.harnessFlakeAttempts[0].timing.firstTextMs, null);
  }
  const source = path.join('bench/results', ledger.at(-1).label, 'summary.json');
  const mixed = read(source);
  const compareArms = () =>
    captureProcess(process.execPath, [script, 'merged/a', 'merged/b'], {
      cwd: root,
      timeoutMs: 30000,
    });
  const mergedFile = 'merged/b/summary.json';
  const arm = read(mergedFile);
  const same = await compareArms();
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /^paired\s+2$/m);
  for (const change of [
    { model: 'other' },
    { temperature: 1 },
    { protocol: benchmarkProtocol(['single-edit'], 2, 0, 'other') },
    { protocol: { ...arm.meta.protocol, homePolicy: 'other' } },
  ]) {
    fs.writeFileSync(
      path.join(root, mergedFile),
      JSON.stringify({ ...arm, meta: { ...arm.meta, ...change } })
    );
    const conflict = await compareArms();
    assert.equal(conflict.status, 2, JSON.stringify(change));
    assert.match(conflict.stderr, /protocol mismatch/);
    assert.match(conflict.stdout, /missing in head/);
    assert.doesNotMatch(conflict.stdout, /discordant pairs/);
  }
  fs.writeFileSync(path.join(root, mergedFile), JSON.stringify(arm));
  const merge = () =>
    captureProcess(
      process.execPath,
      ['scripts/interleave-bench.mjs', '--merge-only', 'a', 'b', '2', 'mixed', 'single-edit'],
      { cwd: root, timeoutMs: 30000 }
    );
  fs.writeFileSync(
    path.join(root, source),
    JSON.stringify({ ...mixed, meta: { ...mixed.meta, model: 'other' } })
  );
  assert.equal((await merge()).status, 2);
  mixed.meta.protocol = benchmarkProtocol(['single-edit'], 1, 0, 'isolated-per-attempt-and-check');
  fs.writeFileSync(path.join(root, source), JSON.stringify(mixed));
  const rejected = await merge();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stdout + rejected.stderr, /protocol mismatch/);
  assert.equal(fs.existsSync(path.join(root, 'mixed/a/summary.json')), false);
  for (const { label } of ledger) {
    const file = path.join('bench/results', label, 'summary.json');
    const old = read(file);
    delete old.meta.protocol;
    fs.writeFileSync(path.join(root, file), JSON.stringify(old));
  }
  const legacy = await captureProcess(
    process.execPath,
    ['scripts/interleave-bench.mjs', '--merge-only', 'a', 'b', '2', 'legacy', 'single-edit'],
    { cwd: root, timeoutMs: 30000 }
  );
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(read('legacy/a/summary.json').meta.protocol, undefined);
}

try {
  const failed = { pass: false, mossExitCode: 1 };
  const retry = row(1, {
    ...failed,
    numTurns: 0,
    tokensIn: 0,
    tokensOut: 0,
    toolCalls: 0,
    wallMs: 8000,
  });
  const report = await compare(
    [row(1), row(2, failed), row(3), row(4, failed)],
    [
      row(1, { totalWallMs: 9000, attempt: 2, harnessFlakeAttempts: [retry] }),
      row(2, { mossExitCode: 1 }),
      row(4, { ...failed, timedOut: true }),
      row(5, {
        ...failed,
        attempt: 3,
        totalWallMs: 3000,
        excludedAsHarnessFlake: true,
        tokensIn: 0,
        tokensOut: 0,
      }),
    ]
  );
  assert.match(report, /pass, two-sided exact over discordant pairs: p=1\.0000/);
  assert.match(report, /diagnostic only/);
  assert.match(report, /missing in head: edit#3/);
  assert.match(report, /missing in control: edit#5/);
  assert.match(
    report,
    /head: checks=2\/4 exit0=1\/4 delivered=1\/4 attempts=7 timeouts=1 exhausted=1/
  );
  assert.match(
    report,
    /head: totalWallMs=14000 wallMs\/delivery=14000 input\/delivery=30 output\/delivery=9/
  );
  assert.match(report, /both pass: 1 pairs/);
  const none = await compare([row(1, failed)], [row(1, failed)]);
  assert.match(none, /wallMs\/delivery=n\/a/);
  assert.match(none, /both pass: 0 pairs/);
  assert.match(await compare([row(1)], []), /missing in head: edit#1/);
  assert.match(await compare([row(1), row(1)], [], 2), /duplicate/);
  assert.match(await compare([], [row(1), row(1)], 2), /duplicate/);
  const many = Array.from({ length: 2000 }, (_, i) => row(i, i < 1000 ? failed : {}));
  assert.match(
    await compare(
      many,
      [...many].reverse().map((r, i) => ({ ...r, sample: i }))
    ),
    /pass, two-sided exact over discordant pairs: p=1\.0000/
  );
  await interleave();
  await gates();
  assert.match(
    await compare([row(1)], [row(1, { tokensOut: undefined })]),
    /output tokens \| n\/a/
  );
  console.log('[bench-comparison] paired significance, coverage, attempts and delivery verified');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
