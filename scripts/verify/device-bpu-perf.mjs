import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { evaluateTaskAcceptance } from '../lib/device-bench-accept.mjs';
import { resolveBenchProvider } from '../lib/device-bench.mjs';
import { bpuCommand, bpuFingerprint } from '../lib/device-bench-bpu.mjs';
import { createDraftTask } from '../../packages/core/dist/task/task-store.js';
import { taskDefineTool } from '../../packages/tools/dist/task-tools.js';
import { deviceExecTool } from '../../packages/tools/dist/device-tools.js';

for (const key of Object.keys(process.env))
  if (key.startsWith('MOSS_DEVICE_')) delete process.env[key];
const deviceId = 'x5-check';
process.env.MOSS_DEVICE_ID = deviceId;

const taskFile = path.resolve(import.meta.dirname, '../../bench/device-tasks/bpu-perf.json');
const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-perf-check-')));
const root = path.join(workspace, '.moss');
const write = (name, records) =>
  fs.writeFileSync(
    path.join(root, name + '.jsonl'),
    records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  );
try {
  const configDir = path.join(workspace, 'config');
  fs.mkdirSync(configDir);
  const configured = {
    provider: 'openai-compatible',
    model: 'test',
    baseUrl: 'https://configured.invalid/v1',
    apiKey: 'fixture-config',
  };
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(configured));
  const previous = process.env.MOSS_BENCH_API_KEY;
  try {
    process.env.MOSS_BENCH_API_KEY = 'fixture-bench';
    const endpoint = 'https://benchmark.invalid/v1';
    const live = await resolveBenchProvider({ isolateConfig: true, configDir, baseUrl: endpoint });
    assert.ok(live.ok && live.apiKey === 'fixture-bench', 'honor the dedicated process key');
    const resolve = (baseUrl) =>
      resolveBenchProvider({ isolateConfig: true, configDir, baseUrl, env: {} });
    assert.equal((await resolve(endpoint)).ok, false, 'a custom endpoint needs its own key');
    assert.equal((await resolve('http://configured.invalid/v1')).ok, false);
    assert.equal((await resolve('https://configured.invalid/other')).ok, false);
    assert.ok((await resolve(configured.baseUrl + '/')).apiKey === configured.apiKey);
    assert.ok((await resolve()).apiKey === configured.apiKey);
  } finally {
    if (previous === undefined) delete process.env.MOSS_BENCH_API_KEY;
    else process.env.MOSS_BENCH_API_KEY = previous;
  }
  fs.mkdirSync(root);
  write(
    'evidence',
    ['bpu_avg_latency_ms', 'bpu_fps'].map((metric) => ({
      metric,
      observed: 'bpu-perf-probe',
      result: 'pass',
      taskId: 'previous',
    }))
  );
  const options = {
    taskFile,
    workspace,
    mode: 'local',
    root,
    stateDir: root,
    token: 'mb01',
    port: 8888,
  };
  const old = await evaluateTaskAcceptance(options);
  assert.equal(old.ok, false, 'constant echoes must never pass');
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const command = bpuCommand(task, options.token);
  const model = task.evidence[0].probe.split(' ')[3];
  const identity = [
    'D-Robotics RDK X5 V1.0',
    'a'.repeat(64) + '  /proc/sys/kernel/random/boot_id',
    'b'.repeat(64) + '  ' + model,
  ].join('\n');
  // X5 B375 archived stdout, including a *different* progress FPS.
  // Hashes and connection are synthetic. No board is contacted by this probe.
  const output = `${identity}
Frame count: 200,  Thread Average: 44.196934 ms,  thread max latency: 45.359001 ms,  thread min latency: 23.263000 ms,  FPS: 45.110771

Running condition:
  Thread number is: 2
  Frame count   is: 200
  Program run time: 4433.671000 ms
Perf result:
  Frame totally latency is: 8839.386719 ms
  Average    latency    is: 44.196934 ms
  Frame      rate       is: 45.109346 FPS`;
  const { taskId } = await createDraftTask(workspace, task.prompt, { targetDeviceId: deviceId });
  const target = { deviceId, kind: 'rdk', host: 'x5.invalid', user: 'root', port: 22 };
  const ctx = {
    workspaceDir: workspace,
    sessionKey: 'test',
    taskId,
    taskContracts: 'allow',
    deviceTargetResolver: () => target,
    deviceConnectionFactory: () => ({
      target,
      status: 'connected',
      async exec(actual) {
        assert.equal(actual, command);
        return { command, stdout: output, stderr: '', durationMs: 1, exitCode: 0, timedOut: false };
      },
    }),
  };
  const defined = await taskDefineTool.execute(
    {
      goal: task.prompt,
      task_id: taskId,
      acceptance_criteria: [
        { metric: 'bpu_perf', scope: 'device', expected: 'contains Perf result:' },
      ],
    },
    ctx
  );
  assert.match(defined, /Task contract/);
  const sent = await deviceExecTool.execute(
    { command, metric: 'bpu_perf', task_id: taskId, persistent: false },
    ctx
  );
  assert.match(sent, /45\.109346 FPS/);
  const row = JSON.parse(
    fs.readFileSync(path.join(root, 'evidence.jsonl'), 'utf8').trim().split('\n').at(-1)
  );
  assert.equal(row.observed, output);
  const current = { code: 0, stdout: identity + '\n', timedOut: false };
  const input = { ...options, mode: 'ssh', expectSha256: bpuFingerprint(current) };
  const check = (result = current, opts = input) =>
    evaluateTaskAcceptance(opts, async (script) => {
      assert.equal(script, task.acceptance[0]);
      assert.ok(!script.includes('hrt_model_exec'));
      return result;
    });
  const valid = await check();
  assert.equal(valid.ok, true, JSON.stringify(valid.problems));
  assert.deepEqual([valid.measurement.latencyMs, valid.measurement.fps], [44.196934, 45.109346]);
  let rejected = 0;
  for (const [name, mutate] of Object.entries({
    'wrong device': (r) => (r.deviceId = 'x3'),
    'stale revision': (r) => r.taskRevision++,
    'wrong command': (r) => (r.details = 'echo bpu-perf-probe'),
    'substituted task': (r) => (r.taskId = 'old'),
    'stale deployment': (r) => (r.deviceExecution.deploymentId = 'old'),
    timeout: (r) => (r.deviceExecution.timedOut = true),
    'failed command': (r) => (r.deviceExecution.exitCode = 1),
    'missing receipt': (r) => delete r.deviceExecution,
    'overridden fail': (r) => (r.automaticResult = 'fail'),
    'board changed': (r) => (r.observed = output.replace('X5', 'X3')),
    'different boot': (r) => (r.observed = output.replace('a'.repeat(64), 'c'.repeat(64))),
    'different model': (r) => (r.observed = output.replace('b'.repeat(64), 'c'.repeat(64))),
    'missing result': (r) => (r.observed = output.split('Perf result:')[0]),
    'wrong latency unit': (r) =>
      (r.observed = output.replace('44.196934 ms\n  Frame', '44.196934 s\n  Frame')),
    'wrong FPS unit': (r) => (r.observed = output.replace('45.109346 FPS', '45.109346 Hz')),
    'partial run': (r) => (r.observed = output.replace('is: 200', 'is: 199')),
    'wrong threads': (r) => (r.observed = output.replace('number is: 2', 'number is: 1')),
    'latency boundary': (r) => (r.observed = output.replace('is: 44.196934', 'is: 100')),
    'rate boundary': (r) => (r.observed = output.replace('45.109346', '10')),
    'merged reports': (r) => (r.observed = output + '\n' + output),
  })) {
    const latest = structuredClone(row);
    mutate(latest);
    write('evidence', name === 'substituted task' ? [latest] : [row, latest]);
    assert.equal((await check()).ok, false, name);
    rejected++;
  }
  write('evidence', [row]);
  for (const override of [
    { code: 1 },
    { timedOut: true },
    { stdout: identity.replace('X5', 'X3') },
  ]) {
    assert.equal((await check({ ...current, ...override })).ok, false);
    rejected++;
  }
  assert.equal((await check(current, { ...input, token: 'mb02' })).ok, false);
  write('deployments', [{ deviceId, deploymentId: 'new' }]);
  assert.equal((await check()).ok, false);
  console.log(
    `[device-bpu-perf] offline receipt replay passed, ${rejected + 3} negatives rejected`
  );
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
