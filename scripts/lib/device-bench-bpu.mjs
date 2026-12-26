import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// One measured device_exec owns both numbers. Bind the command to the sample,
// including on retries in different workspaces with the same board/model.
export function bpuCommand(task, token) {
  if (!/^[a-z0-9_-]+$/i.test(token ?? '')) throw new Error('missing BPU sample id');
  return `${task.acceptance[0]} && ${task.evidence[0].probe} # ${token}`;
}

function digest(stdout) {
  return createHash('sha256').update(stdout.trim()).digest('hex');
}

export function bpuFingerprint(result) {
  if (result.code !== 0 || result.timedOut) throw new Error('BPU identity probe failed');
  return digest(result.stdout);
}

function ledger(workspace, name) {
  const file = path.join(workspace, '.moss', name + '.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

// The progress FPS differs from the final throughput on X5. Only parse the
// final summary, and reject concatenated or partial reports.
function parsePerf(stdout) {
  const sections = stdout.split(/^Running condition:\s*$/m);
  if (sections.length !== 2) throw new Error('expected a single X5 performance summary');
  const fields = sections[1]
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '));
  const [threads, frames, duration, header, total, average, rate] = fields;
  if (
    fields.length !== 7 ||
    threads !== 'Thread number is: 2' ||
    frames !== 'Frame count is: 200' ||
    !/^Program run time: \d+(?:\.\d+)? ms$/.test(duration) ||
    header !== 'Perf result:' ||
    !/^Frame totally latency is: \d+(?:\.\d+)? ms$/.test(total)
  )
    throw new Error('expected a complete 2-thread, 200-frame X5 report');
  const latencyMs = Number(/^Average latency is: (\d+(?:\.\d+)?) ms$/.exec(average)?.[1]);
  const fps = Number(/^Frame rate is: (\d+(?:\.\d+)?) FPS$/.exec(rate)?.[1]);
  if (!(latencyMs > 0 && latencyMs < 100 && fps > 10 && Number.isFinite(fps)))
    throw new Error(`BPU failed: ${latencyMs} ms, ${fps} FPS (require <100 ms and >10 FPS)`);
  return { threads: 2, frames: 200, latencyMs, fps };
}

export function readBpuMeasurement(task, { workspace, token, expectSha256 }) {
  const deviceId = process.env.MOSS_DEVICE_ID?.trim() || 'device-bench';
  const [created, ...others] = ledger(workspace, 'task-events').filter(
    (e) => e.type === 'task_created'
  );
  const contract = ledger(workspace, 'tasks').at(-1);
  const taskId = created?.taskId;
  if (
    !taskId ||
    others.length ||
    contract?.taskId !== taskId ||
    contract.targetDeviceId !== deviceId ||
    !contract.acceptanceCriteria.some(
      (c) =>
        c.metric === 'bpu_perf' &&
        c.scope === 'device' &&
        c.expected === 'contains Perf result:' &&
        c.required !== false
    )
  )
    throw new Error('expected a single current task with a required bpu_perf device criterion');
  const row = ledger(workspace, 'evidence').findLast(
    (e) => e.metric === 'bpu_perf' && e.taskId === taskId
  );
  // This task measures a shipped model. No deployment, including an unrelated
  // upload that finished after measurement, is eligible.
  if (
    ledger(workspace, 'deployments').some((d) => d.deviceId === deviceId) ||
    !row?.evidenceId ||
    row.source !== 'device_exec' ||
    row.deviceId !== deviceId ||
    row.taskRevision !== (contract.revision ?? 0) ||
    row.details !== bpuCommand(task, token) ||
    row.deviceExecution?.deploymentId !== null ||
    row.deviceExecution.exitCode !== 0 ||
    row.deviceExecution.timedOut !== false ||
    row.result !== 'pass' ||
    row.automaticResult !== 'pass' ||
    row.expected !== 'contains Perf result:' ||
    row.observationRedacted ||
    typeof row.observed !== 'string'
  )
    throw new Error('missing current device_exec receipt for bpu_perf');
  const [board, boot, model, ...report] = row.observed.split(/\r?\n/);
  const modelPath =
    /^hrt_model_exec perf --model_file (\/\S+) --thread_num 2 --frame_count 200$/.exec(
      task.evidence[0].probe
    )?.[1];
  const modelFile = /^([a-f0-9]{64}) {2}(\/\S+)$/.exec(model);
  if (
    !/\bRDK X5\b/.test(board) ||
    !/^[a-f0-9]{64} {2}\/proc\/sys\/kernel\/random\/boot_id$/.test(boot) ||
    !modelFile ||
    modelFile[2] !== modelPath ||
    digest([board, boot, model].join('\n')) !== expectSha256
  )
    throw new Error('BPU board, boot or model differs from the initial snapshot');
  return {
    taskId,
    taskRevision: row.taskRevision,
    evidenceId: row.evidenceId,
    deviceId,
    board,
    modelPath,
    modelSha256: modelFile[1],
    deploymentId: null,
    fingerprint: expectSha256,
    ...parsePerf(report.join('\n')),
  };
}
