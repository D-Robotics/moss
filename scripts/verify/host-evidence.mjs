import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '@rdk-moss/agent';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-host-evidence-')));
try {
  const workspaceDir = path.join(root, 'source');
  await fs.mkdir(workspaceDir);
  const file = path.join(workspaceDir, 'index.js');
  await fs.writeFile(file, 'export const score = 1;');
  const criterion = { metric: 'score', expected: '>=1', hostOnly: true };
  const options = { acceptanceCriteria: [criterion] };
  await sdk.withTaskStorage(workspaceDir, path.join(root, 'state'), async () => {
    const task = await sdk.createDraftTask(workspaceDir, 'Check quality', options);
    const { taskId, goal } = task;
    const record = {
      taskId,
      taskRevision: 0,
      source: 'host',
      metric: criterion.metric,
      observed: 1,
      result: 'pass',
      timestamp: 1,
      evidenceId: 'score-1',
    };
    const ctx = { workspaceDir, taskId };
    const check = async () =>
      (await sdk.evaluateContractAcceptance(workspaceDir, taskId)).verdict.criteriaResults[0];
    assert.equal(sdk.evaluateAcceptance(task, [record]).verdict, 'fail');
    const note = await sdk.recordEvidenceTool.execute({ ...record, hostOrigin: true }, ctx);
    assert.match(note, /^Error: .*host/);
    await sdk.appendEvidenceRecord(workspaceDir, { ...record, hostOrigin: true });
    assert.equal((await check()).result, 'no-evidence');
    const unguarded = { metric: 'score', expected: '>=1' };
    const extend = await sdk.taskDefineTool.execute(
      { goal, acceptance_criteria: [unguarded] },
      ctx
    );
    assert.doesNotMatch(extend, /^Error:/);
    assert.equal((await sdk.listTaskRecords(workspaceDir))[0].acceptanceCriteria[0].hostOnly, true);
    await assert.rejects(
      sdk.appendTaskRecord(workspaceDir, { ...task, acceptanceCriteria: [unguarded] }),
      /revision/
    );
    await assert.rejects(
      sdk.recordHostEvidence(workspaceDir, { ...record, taskRevision: 1 }),
      /revision/
    );
    await assert.rejects(
      sdk.recordHostEvidence(workspaceDir, { ...record, metric: 'tests_pass' }),
      /tests_pass/
    );
    const hostInputVersion = await sdk.hostEvidenceInputVersion(workspaceDir);
    assert.ok(hostInputVersion);
    await sdk.recordHostEvidence(workspaceDir, { ...record, hostInputVersion });
    assert.equal((await check()).result, 'pass');
    const [saved] = await sdk.listEvidenceRecords(workspaceDir);
    assert.equal(saved.hostInputVersion, hostInputVersion);
    assert.equal(saved.hostOrigin, true);
    await fs.writeFile(file, 'export const score = 20;');
    assert.equal((await check()).result, 'no-evidence');
    await assert.rejects(
      sdk.recordHostEvidence(workspaceDir, { ...record, hostInputVersion }),
      /input/i
    );
    await sdk.recordHostEvidence(workspaceDir, {
      ...record,
      timestamp: 2,
      evidenceId: 'score-2',
      observed: 20,
    });
    assert.equal((await check()).evidenceId, 'score-2');
    const revised = await sdk.createDraftTask(workspaceDir, goal, options);
    const previous = { ...record, taskId: revised.taskId };
    await sdk.recordHostEvidence(workspaceDir, previous);
    await sdk.applyTaskRevision(workspaceDir, revised.taskId, {
      expectedRevision: 0,
      revisionId: 'second',
      changes: { goal: 'Check the new score' },
      sourceMessageIds: ['user-2'],
    });
    await assert.rejects(sdk.recordHostEvidence(workspaceDir, previous), /revision/);
    const current = (await sdk.listTaskRecords(workspaceDir)).find(
      (t) => t.taskId === revised.taskId
    );
    assert.equal(
      sdk.evaluateAcceptance(current, await sdk.listEvidenceRecords(workspaceDir)).verdict,
      'fail'
    );
    const chat = (rows, beforeReturn) =>
      sdk.evaluateChatConclusion(
        { toolCalls: [], toolResults: [] },
        {
          workspaceDir,
          runId: taskId,
          sessionKey: 'session',
          acceptance: {
            criteria: [criterion],
            revision: 1,
            collectEvidence: async () => {
              await beforeReturn?.();
              return rows;
            },
          },
        }
      );
    assert.equal((await chat([record])).status, 'incomplete');
    assert.equal(
      (await chat([{ ...record, taskRevision: 1, taskId: 'other' }])).status,
      'incomplete'
    );
    assert.equal((await chat([{ ...record, taskRevision: 1 }])).status, 'accepted');
    assert.equal(
      (
        await chat([
          { ...record, taskRevision: 1 },
          { ...record, taskRevision: 1, hostInputVersion },
        ])
      ).status,
      'incomplete'
    );
    assert.equal(
      (await chat([{ ...record, taskRevision: 1 }], () => fs.writeFile(file, 'changed'))).status,
      'incomplete'
    );
    await assert.rejects(fs.stat(path.join(workspaceDir, '.moss')), { code: 'ENOENT' });
    // A passing shell command must not authorize a missing host-only observation.
    const deps = {
      workspaceDir,
      runTurn: async () => 'draft',
      maxRepairAttempts: 0,
      acceptanceExecutor: async () => ({
        passed: true,
        exitCode: 0,
        timedOut: false,
        tail: 'ok',
        endedAt: Date.now(),
      }),
    };
    const mixed = await sdk.runTask(deps, 'Check the suite and score', {
      ...options,
      acceptanceCommand: 'check',
    });
    assert.notEqual(mixed.conclusion.status, 'accepted');
    assert.deepEqual(
      mixed.conclusion.unmet.map((c) => c.metric),
      ['score']
    );
    await sdk.recordHostEvidence(workspaceDir, {
      ...record,
      taskId: mixed.snapshot.taskId,
      evidenceId: 'host-score',
    });
    const resolved = await sdk.resumeTask(deps, mixed.snapshot.taskId);
    assert.equal(resolved.conclusion.status, 'accepted');
    assert.deepEqual(
      resolved.conclusion.criteria.map((c) => c.metric),
      ['acceptance_command', 'score']
    );
    assert.equal(resolved.conclusion.evidenceIds.length, 2);
  });
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
