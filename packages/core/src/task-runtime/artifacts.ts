import { taskStorageRoot } from '@rdk-moss/foundation/utils/task-storage.js';
/**
 * Task artifact store (robotics closed loop) — the canonical reader/writer
 * layer for the workspace `.moss/` JSONL artifacts (tasks, evidence,
 * acceptance; deployments delegate to the device layer). Lives in core so the
 * TUI, REPL and headless task runtimes all read the same data through one
 * implementation; tools re-export these to keep the SDK surface stable.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DeploymentRecord } from '@rdk-moss/contracts/deployment.js';
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import type { AcceptanceVerdict, TaskContract } from '@rdk-moss/contracts/task.js';
import type { TaskEvent } from '@rdk-moss/contracts/task-runtime.js';
import { listDeploymentRecords } from '@rdk-moss/device/deployment.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { redactEgress } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { ensureMossRuntimeGitignore } from '@rdk-moss/foundation/utils/workspace-paths.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { TaskExecutionSupersededError } from '../task/task-execution-guard.js';
import { UNSTABLE_INPUTS, workspaceInputVersion } from '../task/acceptance-inputs.js';
import {
  withTaskEventLock,
  withTaskArtifactReadLock,
  getTaskStateSnapshot,
  listTaskEvents,
} from '../task/task-store.js';

import {
  acceptanceAppendDispatched,
  assertTaskAppendScopeOpen,
} from '../task/acceptance-commit-scope.js';

const jsonlLog = getRootLogger().child('task-jsonl');

/** One warn per file per process; later reads of the same torn file are debug. */
const jsonlParseWarned = new Set<string>();

function redactEvidenceRecord(record: EvidenceRecord): EvidenceRecord {
  const observed =
    typeof record.observed === 'string' ? redactEgress(record.observed) : record.observed;
  return {
    ...record,
    ...(record.expected !== undefined ? { expected: redactEgress(record.expected) } : {}),
    ...(observed !== undefined ? { observed } : {}),
    ...(observed !== record.observed ? { observationRedacted: true } : {}),
    ...(record.details !== undefined ? { details: redactEgress(record.details) } : {}),
  };
}

export interface TaskArtifacts {
  /** Latest contract version per taskId, in first-definition order. */
  tasks: TaskContract[];
  /** Newest first. */
  evidence: EvidenceRecord[];
  /** Newest first. */
  deployments: DeploymentRecord[];
  /** File order (oldest first) — verdict history matters for repair cycles. */
  acceptance: AcceptanceVerdict[];
}

/**
 * Read a JSONL file line by line. A torn or non-JSON line is skipped so one
 * bad line cannot hide every earlier record. Missing files are empty.
 * The first skip for a file warns once; later reads only debug.
 */
export async function readJsonlFile<T>(file: string): Promise<T[]> {
  return withTaskArtifactReadLock(path.dirname(path.dirname(file)), [], async () => {
    const before = await readPendingAppend(file);
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // An interrupted writer retains a durable prepare record. Never replay its
    // uncertain tail, including when both the original sync and rollback failed.
    const after = await readPendingAppend(file);
    const pending =
      before === undefined ? after : after === undefined ? before : Math.min(before, after);
    if (pending !== undefined) {
      const bytes = Buffer.from(raw);
      if (pending > bytes.length) throw new Error(`unconfirmed task append: ${file}`);
      raw = bytes.subarray(0, pending).toString('utf8');
    }
    const rows: T[] = [];
    let skipped = 0;
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        rows.push(JSON.parse(line) as T);
      } catch {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      const key = path.resolve(file);
      const payload = { file: key, skipped };
      if (jsonlParseWarned.has(key)) {
        jsonlLog.debug('skipping unparseable jsonl line', payload);
      } else {
        jsonlParseWarned.add(key);
        jsonlLog.warn('skipping unparseable jsonl line', payload);
      }
    }
    return rows;
  });
}

async function readPendingAppend(file: string): Promise<number | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(`${file}.pending`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const pending = JSON.parse(raw) as { originalSize?: unknown };
  if (!Number.isSafeInteger(pending.originalSize) || Number(pending.originalSize) < 0) {
    throw new Error(`unconfirmed task append: ${file}`);
  }
  return Number(pending.originalSize);
}

async function syncParentDirectory(file: string): Promise<void> {
  // Windows does not expose directory fsync through Node. File barriers still
  // run on Windows; POSIX additionally persists directory entries.
  if (process.platform === 'win32') return;
  const directory = await fs.open(path.dirname(file), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function prepareAppend(
  file: string,
  originalSize: number,
  created?: () => void
): Promise<void> {
  const prepare = await fs.open(file, 'wx');
  created?.();
  let failed = false;
  try {
    await prepare.writeFile(JSON.stringify({ originalSize }), 'utf8');
    await prepare.sync();
    await syncParentDirectory(file);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) await prepare.close().catch(() => {});
    else await prepare.close();
  }
}

/**
 * Append one JSONL record. If the file does not end in a newline, write one
 * first so a torn trailing line is not glued to the new record. Callers that
 * share a file across processes must hold their own lock around this; the
 * task-event lock is not re-entrant.
 */
export async function appendJsonlFile(
  file: string,
  record: unknown,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  if ((await readPendingAppend(file)) !== undefined) {
    throw new Error(`unconfirmed task append requires recovery: ${file}`);
  }
  await ensureTrailingNewline(file);
  signal?.throwIfAborted();
  const previous = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const originalSize = previous?.size ?? 0;
  const pendingFile = `${file}.pending`;
  const workspaceDir = path.dirname(path.dirname(file));
  const evidence = path.basename(file) === 'evidence.jsonl';
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let dispatched = false;
  let ownedPrepare = false;
  try {
    assertTaskAppendScopeOpen(workspaceDir, evidence);
    await prepareAppend(pendingFile, originalSize, () => {
      ownedPrepare = true;
    });
    signal?.throwIfAborted();
    assertTaskAppendScopeOpen(workspaceDir, evidence);
    if (path.basename(file) === 'acceptance.jsonl')
      acceptanceAppendDispatched(
        path.dirname(path.dirname(file)),
        (record as AcceptanceVerdict).verdict === 'pass'
      );
    dispatched = true;
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
    handle = await fs.open(file, 'r+');
    await handle.sync();
    if (!previous) await syncParentDirectory(file);
    await handle.close();
    handle = undefined;
    await fs.unlink(pendingFile);
    await syncParentDirectory(pendingFile);
  } catch (error) {
    if (!dispatched) {
      // wx proves ownership, and no data append has been issued. The workspace
      // mutex still protects the original prefix, even if prepare itself is torn.
      if (ownedPrepare) {
        try {
          await fs.unlink(pendingFile);
          await syncParentDirectory(pendingFile);
        } catch {
          // An uncertain directory barrier must retain a bounded recovery marker.
          await readPendingAppend(file)
            .then(async (pending) => {
              if (pending === undefined) await prepareAppend(pendingFile, originalSize);
            })
            .catch(() => {});
        }
      }
      throw error;
    }
    // Callers hold the workspace write lock. A failed sync must not leave a
    // process-visible accepted record which replay would mistake for success.
    // If the final directory barrier failed after unlink, restore the bounded
    // prepare record before attempting compensation.
    await readPendingAppend(file)
      .then(async (pending) => {
        if (pending === undefined) await prepareAppend(pendingFile, originalSize);
      })
      .catch(() => {});
    const rollback = handle ?? (await fs.open(file, 'r+').catch(() => undefined));
    try {
      if (rollback) {
        await rollback.truncate(originalSize);
        await rollback.sync();
        await fs.unlink(pendingFile).catch((unlinkError: NodeJS.ErrnoException) => {
          if (unlinkError.code !== 'ENOENT') throw unlinkError;
        });
        await syncParentDirectory(pendingFile);
      }
    } catch {
      // Preserve the original IO failure; failed compensation never attests PASS.
    } finally {
      if (rollback !== handle) await rollback?.close().catch(() => {});
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function ensureTrailingNewline(file: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, 'r+');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (stat.size === 0) return;
    const buf = Buffer.alloc(1);
    const { bytesRead } = await handle.read(buf, 0, 1, stat.size - 1);
    if (bytesRead === 1 && buf[0] !== 0x0a) {
      await handle.write(Buffer.from('\n'), 0, 1, stat.size);
    }
  } finally {
    await handle.close();
  }
}

export async function appendTaskRecord(
  workspaceDir: string,
  task: TaskContract,
  signal?: AbortSignal
): Promise<void> {
  return withTaskEventLock(workspaceDir, () =>
    appendTaskRecordUnlocked(workspaceDir, task, signal)
  );
}

/** Only for the acceptance writer, which already holds the workspace lock. */
export async function appendTaskRecordUnlocked(
  workspaceDir: string,
  task: TaskContract,
  signal?: AbortSignal,
  current?: TaskContract
): Promise<void> {
  current ??= (await readTaskRecords(workspaceDir)).get(task.taskId);
  // A concurrent writer may have added a host check since task_define read its copy.
  if (
    current?.acceptanceCriteria.some(
      (old) =>
        old.hostOnly &&
        (task.targetDeviceId !== current.targetDeviceId ||
          !task.acceptanceCriteria.some(
            (c) =>
              c.hostOnly &&
              c.metric === old.metric &&
              c.expected === old.expected &&
              c.scope === old.scope &&
              (old.required === false || c.required !== false)
          ))
    )
  )
    throw new MossError({
      code: ErrorCode.EXECUTION_REVISION_CONFLICT,
      message: `task ${task.taskId}: changing host checks requires a task revision`,
    });
  if (
    current?.status === 'accepted' &&
    (await getTaskStateSnapshot(workspaceDir, task.taskId))?.phase === 'accepted' &&
    !isDeepStrictEqual({ ...current, updatedAt: 0 }, { ...task, updatedAt: 0 })
  ) {
    throw new MossError({
      code: ErrorCode.EXECUTION_STATE_INVALID,
      message: `task ${task.taskId}: accepted tasks are immutable; create a new task`,
    });
  }
  if (current && (current.revision ?? 0) > 0) {
    if ((task.revision ?? 0) !== current.revision) {
      throw new TaskExecutionSupersededError(`task ${task.taskId}: stale task revision`);
    }
    for (const field of [
      'goal',
      'originalGoal',
      'constraints',
      'targetDeviceId',
      'expectedBehavior',
    ] as const) {
      if (JSON.stringify(task[field]) !== JSON.stringify(current[field])) {
        throw new MossError({
          code: ErrorCode.EXECUTION_REVISION_CONFLICT,
          message: `task ${task.taskId}: ${field} must change through applyTaskRevision`,
        });
      }
    }
  }
  ensureMossRuntimeGitignore(taskStorageRoot(workspaceDir));
  await appendJsonlFile(
    path.join(taskStorageRoot(workspaceDir), '.moss', 'tasks.jsonl'),
    task,
    signal
  );
}

export async function listTaskRecords(workspaceDir: string, limit = 50): Promise<TaskContract[]> {
  return [...(await readTaskRecords(workspaceDir)).values()].slice(-limit);
}

/** Caller holds the workspace lock. Replay revisions and lifecycle from the same committed prefix. */
export async function readTaskHistory(workspaceDir: string, taskId: string) {
  const rows = await listTaskEvents(workspaceDir);
  const contract = (await readTaskRecords(workspaceDir, rows)).get(taskId);
  return { contract, events: rows.filter((event) => event.taskId === taskId) };
}

async function readTaskRecords(workspaceDir: string, events?: TaskEvent[]) {
  const parsed = await readJsonlFile<TaskContract>(
    path.join(taskStorageRoot(workspaceDir), '.moss', 'tasks.jsonl')
  );
  // Latest version of each taskId wins (contracts are re-defined as they evolve).
  const byId = new Map(parsed.map((task) => [task.taskId, task]));
  if (!byId.size) return byId;
  for (const event of events ?? (await listTaskEvents(workspaceDir))) {
    if (event.type !== 'task_revised') continue;
    const contract = event.data?.contract as TaskContract | undefined;
    if (
      !contract ||
      contract.taskId !== event.taskId ||
      !Number.isSafeInteger(contract.revision) ||
      contract.revision !== event.data?.revision ||
      (contract.revision ?? 0) < 1
    ) {
      throw new MossError({
        code: ErrorCode.EXECUTION_STORE_FAILED,
        message: `task ${event.taskId}: invalid task revision record`,
      });
    }
    const current = byId.get(event.taskId);
    if (current && (contract.revision ?? 0) > (current.revision ?? 0)) {
      byId.set(event.taskId, contract);
    }
  }
  return byId;
}

export async function appendEvidenceRecord(
  workspaceDir: string,
  record: EvidenceRecord
): Promise<void> {
  const note = { ...record };
  delete note.hostOrigin;
  delete note.hostInputVersion;
  await appendEvidenceRecordWithSignal(workspaceDir, note);
}

/** Bind an external measurement to the current task revision and mounted workspace. */
export async function recordHostEvidence(
  workspaceDir: string,
  record: EvidenceRecord & { taskId: string; taskRevision: number },
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const row = { ...record };
  if (
    !row.taskId ||
    !Number.isSafeInteger(row.taskRevision) ||
    row.taskRevision < 0 ||
    !row.evidenceId ||
    !Number.isFinite(row.timestamp) ||
    !row.metric ||
    !row.source
  )
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message:
        'Host evidence requires taskId, taskRevision, evidenceId, timestamp, metric and source.',
    });
  if (row.metric === 'tests_pass')
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Use run_tests for tests_pass.',
    });
  const version = await workspaceInputVersion(workspaceDir, signal);
  if (!version || (row.hostInputVersion !== undefined && row.hostInputVersion !== version))
    throw new TaskExecutionSupersededError(UNSTABLE_INPUTS);
  await appendEvidenceRecordWithSignal(
    workspaceDir,
    { ...row, hostOrigin: true, hostInputVersion: version },
    signal,
    (task) => {
      if (!task || !task.acceptanceCriteria.some((c) => c.metric === row.metric))
        throw new MossError({
          code: ErrorCode.USER_INPUT_INVALID,
          message: `task ${row.taskId}: unknown task or evidence metric`,
        });
    }
  );
}

/** Internal harness path; the public two-argument artifact API stays unchanged. */
export async function appendEvidenceRecordWithSignal(
  workspaceDir: string,
  record: EvidenceRecord,
  signal?: AbortSignal,
  check?: AcceptanceGuard
): Promise<void> {
  await withTaskEventLock(workspaceDir, async () => {
    const { contract: task, events } = record.taskId
      ? await readTaskHistory(workspaceDir, record.taskId)
      : { contract: undefined, events: [] };
    check?.(task, events);
    const revision = task?.revision ?? 0;
    if (record.taskRevision !== undefined && record.taskRevision !== revision) {
      throw new TaskExecutionSupersededError(`task ${record.taskId}: stale evidence revision`);
    }
    ensureMossRuntimeGitignore(taskStorageRoot(workspaceDir));
    await appendJsonlFile(
      path.join(taskStorageRoot(workspaceDir), '.moss', 'evidence.jsonl'),
      redactEvidenceRecord({ ...record, ...(task ? { taskRevision: revision } : {}) }),
      signal
    );
  });
}

export async function listEvidenceRecords(
  workspaceDir: string,
  limit = 100
): Promise<EvidenceRecord[]> {
  const parsed = await readJsonlFile<EvidenceRecord>(
    path.join(taskStorageRoot(workspaceDir), '.moss', 'evidence.jsonl')
  );
  return parsed.slice(-limit).reverse();
}

/** Filter by deployment before choosing the latest measurement for a criterion. */
export async function listTaskEvidenceRecords(
  workspaceDir: string,
  taskId: string | string[],
  verifySource = false
): Promise<EvidenceRecord[]> {
  return (await taskEvidenceSnapshot(workspaceDir, taskId, verifySource)).observations;
}

/** Preserve raw records for comparison after unlocked source verification. */
export async function taskEvidenceSnapshot(
  workspaceDir: string,
  taskId: string | string[],
  verifySource: boolean
) {
  const ids = new Set(typeof taskId === 'string' ? [taskId] : taskId);
  if (!ids.size) return { evidence: [], observations: [] };
  const rows = (
    await readJsonlFile<EvidenceRecord>(
      path.join(taskStorageRoot(workspaceDir), '.moss', 'evidence.jsonl')
    )
  ).filter((row) => row?.taskId && ids.has(row.taskId));
  if (!rows.some((row) => row.deviceExecution)) return { evidence: rows, observations: rows };
  const deployments = await listDeploymentRecords(workspaceDir, Number.MAX_SAFE_INTEGER);
  const latest = new Map<string, string>();
  const measured = new Set(rows.map((r) => r.deviceExecution?.deploymentId));
  const stale = new Set<string>();
  for (const d of deployments) {
    if (latest.has(d.deviceId)) continue;
    latest.set(d.deviceId, d.deploymentId);
    if (verifySource && d.sync && measured.has(d.deploymentId)) {
      const { sourceMatchesDeployment } = await import('@rdk-moss/device/workspace-sync.js');
      if (!(await sourceMatchesDeployment(workspaceDir, d))) stale.add(d.deviceId);
    }
  }
  const current = rows.filter(
    (row) =>
      !row.deviceExecution ||
      (row.deviceId && row.deviceExecution.deploymentId === (latest.get(row.deviceId) ?? null))
  );
  return {
    evidence: current,
    observations: current.filter((row) => !row.deviceId || !stale.has(row.deviceId)),
  };
}

/** Reuse the writer's committed prefix so a correction cannot race this append. */
export type AcceptanceGuard = (task: TaskContract | undefined, events: TaskEvent[]) => void;

export async function appendAcceptanceVerdict(
  workspaceDir: string,
  verdict: AcceptanceVerdict,
  signal?: AbortSignal
): Promise<void> {
  return commitAcceptance(workspaceDir, [verdict], { signal });
}

/** The command, file scans and evidence collection must finish before taking this lock. */
export async function commitAcceptance(
  workspaceDir: string,
  rows: [AcceptanceVerdict, ...AcceptanceVerdict[]],
  options: {
    signal?: AbortSignal;
    check?: AcceptanceGuard;
    task?: TaskContract;
    evidence?: EvidenceRecord[];
    publish?: (events: TaskEvent[]) => Promise<void>;
  }
): Promise<void> {
  const { signal, check, task, publish, evidence } = options;
  const { taskId } = rows[0];
  await withTaskEventLock(workspaceDir, async () => {
    const { contract, events } = await readTaskHistory(workspaceDir, taskId);
    check?.(contract, events);
    const revision = contract?.revision ?? 0;
    if (rows.some((row) => row.taskId !== taskId || (row.taskRevision ?? 0) !== revision))
      throw new TaskExecutionSupersededError(`task ${taskId}: stale acceptance revision`);
    if (
      evidence &&
      !isDeepStrictEqual(evidence, await listTaskEvidenceRecords(workspaceDir, taskId))
    )
      throw new TaskExecutionSupersededError(`task ${taskId}: acceptance evidence changed`);
    ensureMossRuntimeGitignore(taskStorageRoot(workspaceDir));
    const file = path.join(taskStorageRoot(workspaceDir), '.moss', 'acceptance.jsonl');
    for (const [index, row] of rows.entries())
      await appendJsonlFile(file, { ...row, taskRevision: revision }, index ? undefined : signal);
    if (!task) return;
    const passed = rows.at(-1)?.verdict === 'pass';
    if (passed ? task.status !== 'accepted' : task.status === 'active')
      await appendTaskRecordUnlocked(
        workspaceDir,
        { ...task, status: passed ? 'accepted' : 'failed', updatedAt: Date.now() },
        passed ? undefined : signal,
        contract
      );
    if (passed) await publish?.(events);
  });
}

export async function listAcceptanceVerdicts(
  workspaceDir: string,
  limit = 200
): Promise<AcceptanceVerdict[]> {
  const parsed = await readJsonlFile<AcceptanceVerdict>(
    path.join(taskStorageRoot(workspaceDir), '.moss', 'acceptance.jsonl')
  );
  return parsed.slice(-limit);
}

/** Load all task artifacts for a workspace in one pass. */
export async function loadTaskArtifacts(workspaceDir: string): Promise<TaskArtifacts> {
  const empty = { tasks: [], evidence: [], deployments: [], acceptance: [] };
  return withTaskArtifactReadLock(workspaceDir, empty, async () => {
    const reads = [
      listTaskRecords(workspaceDir, 200),
      listEvidenceRecords(workspaceDir, 1000),
      listDeploymentRecords(workspaceDir, 100),
      listAcceptanceVerdicts(workspaceDir, 200),
    ] as const;
    const [tasks, evidence, deployments, acceptance] = await Promise.all(reads).catch(
      async (error) => {
        // Keep ownership until every sibling read has stopped using this snapshot.
        await Promise.allSettled(reads);
        throw error;
      }
    );
    return { tasks, evidence, deployments, acceptance };
  });
}
