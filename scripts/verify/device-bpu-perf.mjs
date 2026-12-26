import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { evaluateTaskAcceptance } from '../lib/device-bench-accept.mjs';

const taskFile = path.resolve(import.meta.dirname, '../../bench/device-tasks/bpu-perf.json');
const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-perf-check-')));
const root = path.join(workspace, '.moss');
const write = (name, records) =>
  fs.writeFileSync(
    path.join(root, name + '.jsonl'),
    records.map((r) => JSON.stringify(r)).join('\n') + '\n'
  );
try {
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
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
