import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function read(name) {
  const file = path.join('.moss', name + '.jsonl');
  if (fs.existsSync(file + '.pending')) throw new Error('Uncommitted ' + name + ' ledger');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function currentDeployment(task, revision) {
  // A late status update cannot move an older deployment ahead of a newer one.
  const deployments = new Map();
  for (const row of read('deployments')) {
    if (row.deviceId === task.targetDeviceId) deployments.set(row.deploymentId, row);
  }
  const latest = [...deployments.values()].at(-1);
  if (!latest) return null;
  if (
    !latest.deploymentId ||
    !['uploaded', 'running'].includes(latest.status) ||
    (latest.taskId && (latest.taskId !== task.taskId || (latest.taskRevision ?? 0) !== revision))
  ) {
    throw new Error('Target deployment is unavailable or belongs to a different task revision');
  }
  if (latest.sync) {
    const file = path.resolve(
      import.meta.dirname,
      '../../../packages/device/dist/workspace-sync.js'
    );
    const { sourceMatchesDeployment } = await import(pathToFileURL(file).href);
    if (!(await sourceMatchesDeployment(process.cwd(), latest)))
      throw new Error('Synced source has changed');
  }
  return latest.deploymentId;
}

async function check(secondMetric) {
  const task = read('tasks').at(-1);
  if (!task?.taskId?.startsWith('task_') || !task.targetDeviceId || task.status !== 'accepted') {
    throw new Error('Expected an accepted task with a target device');
  }
  const revision = task.revision ?? 0;
  const owns = (row) => row.taskId === task.taskId;
  const events = read('task-events').filter(owns);
  const event = events.findLast((row) =>
    ['acceptance_pass', 'acceptance_fail', 'task_revised', 'replanning_started'].includes(row.type)
  );
  if (
    event?.type !== 'acceptance_pass' ||
    event.phase !== 'accepted' ||
    event.data?.taskRevision !== revision ||
    event.data?.acceptanceSource !== 'contract'
  ) {
    throw new Error('Missing current contract acceptance event');
  }
  const verdict = read('acceptance').findLast(owns);
  if (
    verdict?.verdict !== 'pass' ||
    !Number.isFinite(verdict.acceptedAt) ||
    verdict.taskRevision !== revision ||
    verdict.unmetRequired !== 0 ||
    verdict.criteriaResults?.length !== 2 ||
    task.acceptanceCriteria?.length !== 2
  ) {
    throw new Error('Missing current two-metric PASS verdict');
  }
  const deploymentId = await currentDeployment(task, revision);
  const evidence = read('evidence').filter(
    (row) =>
      owns(row) &&
      row.taskRevision === revision &&
      row.deviceId === task.targetDeviceId &&
      row.deviceExecution?.deploymentId === deploymentId
  );
  for (const metric of ['device_reachable', secondMetric]) {
    const criterion = task.acceptanceCriteria.find((row) => row.metric === metric);
    const expected = metric === 'hostname_reported' ? 'matches ^[A-Za-z0-9_.-]+$' : '>=1';
    if (
      criterion?.expected !== expected ||
      criterion.required === false ||
      criterion.scope === 'local'
    ) {
      throw new Error('Invalid device criterion ' + metric);
    }
    let last;
    for (const row of evidence) {
      if (row.metric === metric && (!last || row.timestamp >= last.timestamp)) last = row;
    }
    if (
      !last?.evidenceId ||
      last.source !== 'device_exec' ||
      last.result !== 'pass' ||
      last.automaticResult !== 'pass' ||
      last.deviceExecution.exitCode !== 0 ||
      last.deviceExecution.timedOut !== false ||
      !Number.isFinite(last.timestamp) ||
      last.timestamp > verdict.acceptedAt ||
      last.expected !== expected ||
      typeof last.observed !== 'string' ||
      !(metric === 'hostname_reported'
        ? /^[A-Za-z0-9_.-]+$/.test(last.observed)
        : /^[1-9][0-9]*$/.test(last.observed))
    ) {
      throw new Error('Missing successful current device measurement for ' + metric);
    }
    const checked = verdict.criteriaResults.find((row) => row.metric === metric);
    if (
      checked?.result !== 'pass' ||
      checked.evidenceId !== last.evidenceId ||
      checked.observed !== last.observed ||
      checked.expected !== expected ||
      !checked.required
    ) {
      throw new Error('Verdict does not cover the latest measurement for ' + metric);
    }
  }
}

export async function scoreDeviceTask(name, secondMetric) {
  try {
    await check(secondMetric);
    console.log(name + ' PASS: both current device measurements match the accepted contract');
  } catch (error) {
    console.error(name + ' FAIL: ' + error.message);
    process.exitCode = 1;
  }
}
