#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcessSync } from '../../packages/foundation/dist/utils/run-process.js';

const root = path.resolve(import.meta.dirname, '../../bench/tasks');
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-device-score-')));
const ledger = path.join(cwd, '.moss');
fs.mkdirSync(ledger);

const taskId = 'task_sample';
const deviceId = 'board-a';
const taskRevision = 2;
const deploymentId = 'deploy-2';
const owner = { taskId, taskRevision };
const deployment = { ...owner, deploymentId, deviceId, status: 'uploaded' };

function records(secondMetric) {
  const acceptanceCriteria = ['device_reachable', secondMetric].map((metric) => ({
    metric,
    expected: metric === 'hostname_reported' ? 'matches ^[A-Za-z0-9_.-]+$' : '>=1',
  }));
  const evidence = acceptanceCriteria.map((criterion, i) => ({
    ...owner,
    ...criterion,
    evidenceId: 'ev_' + i,
    deviceId,
    source: 'device_exec',
    timestamp: i + 1,
    result: 'pass',
    automaticResult: 'pass',
    observed: criterion.metric === 'hostname_reported' ? 'rdk-local' : '32',
    deviceExecution: { deploymentId, exitCode: 0, timedOut: false },
  }));
  const criteriaResults = evidence.map(({ metric, expected, observed, evidenceId }) => ({
    metric,
    expected,
    observed,
    evidenceId,
    result: 'pass',
    required: true,
  }));
  return {
    tasks: [
      {
        taskId,
        revision: taskRevision,
        targetDeviceId: deviceId,
        status: 'accepted',
        acceptanceCriteria,
      },
    ],
    evidence,
    deployments: [{ ...deployment }],
    acceptance: [{ ...owner, verdict: 'pass', criteriaResults, unmetRequired: 0, acceptedAt: 4 }],
    'task-events': [
      {
        taskId,
        type: 'acceptance_pass',
        phase: 'accepted',
        timestamp: 5,
        data: { taskRevision, acceptanceSource: 'contract' },
      },
    ],
  };
}

let checks = 0;
try {
  for (const [name, metric] of [
    ['task-os-b-device', 'runtime_healthy'],
    ['device-observe-evidence', 'hostname_reported'],
  ]) {
    const check = (label, mutate, status = 1) => {
      const data = records(metric);
      mutate(data);
      for (const [key, rows] of Object.entries(data)) {
        fs.writeFileSync(
          path.join(ledger, key + '.jsonl'),
          rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
        );
      }
      const result = runProcessSync(process.execPath, [path.join(root, name, 'check.mjs')], {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
        env: { PATH: process.env.PATH },
      });
      assert.equal(
        result.status,
        status,
        name + ' / ' + label + ' / ' + result.stdout + result.stderr
      );
      assert.match(
        status ? result.stderr : result.stdout,
        new RegExp(name + (status ? ' FAIL' : ' PASS'))
      );
      checks++;
    };
    check('current deployed measurements', () => {}, 0);
    check(
      'read-only without deployment',
      (d) => {
        d.deployments = [];
        for (const row of d.evidence) row.deviceExecution.deploymentId = null;
      },
      0
    );
    check('other device', (d) => {
      d.evidence[0].deviceId = 'board-b';
    });
    check('other task', (d) => {
      d.evidence[0].taskId = 'task_other';
    });
    check('other deployment', (d) => {
      d.evidence[0].deviceExecution.deploymentId = 'deploy-old';
    });
    check('old measurement accepted by an earlier verdict', (d) => {
      d.acceptance[0].acceptedAt = 1;
    });
    check('overridden failure', (d) => {
      d.evidence[1].automaticResult = 'fail';
    });
    check('old task revision', (d) => {
      d.evidence[1].taskRevision--;
    });
    check('old event', (d) => {
      d['task-events'][0].data.taskRevision--;
    });
    check('old verdict', (d) => {
      d.acceptance[0].taskRevision--;
    });
    check('superseded verdict', (d) => {
      d.acceptance.push({ ...owner, verdict: 'fail' });
    });
    check('missing execution', (d) => {
      delete d.evidence[0].deviceExecution;
    });
    check('failed execution', (d) => {
      d.evidence[0].deviceExecution.exitCode = 1;
    });
    check('timed out', (d) => {
      d.evidence[0].deviceExecution.timedOut = true;
    });
    check('latest failed with tied timestamp', (d) => {
      d.evidence.push({ ...d.evidence[0], evidenceId: 'ev_retry', result: 'fail' });
    });
    check('stale receipt in verdict', (d) => {
      d.acceptance[0].criteriaResults[0].evidenceId = 'ev_old';
    });
    check('late completion of old deployment', (d) => {
      d.deployments.push({ ...deployment, deploymentId: 'newer' }, { ...deployment });
    });
    check('wrong deployment task', (d) => {
      d.deployments[0].taskId = 'task_other';
    });
    check('failed deployment', (d) => {
      d.deployments[0].status = 'failed';
    });
    check(
      'unchanged synced version',
      (d) => {
        d.deployments[0].artifactPath = cwd;
        d.deployments[0].sync = {
          version: createHash('sha256').update('[]').digest('hex'),
          excludes: ['.moss'],
          maxFileBytes: 1000,
        };
      },
      0
    );
    check('stale synced version', (d) => {
      d.deployments[0].artifactPath = cwd;
      d.deployments[0].sync = { version: 'old', excludes: ['.moss'], maxFileBytes: 1000 };
    });
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
console.log('[device-bench-evidence] ' + checks + ' offline checker cases passed');
