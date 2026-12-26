#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureProcess } from './lib/proc.mjs';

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
  console.log('[bench-comparison] paired significance, coverage, attempts and delivery verified');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
