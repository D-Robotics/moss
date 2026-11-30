/**
 * `moss task artifacts` — human-facing visibility into the robotics closed loop
 * (formerly `moss tasks`; the verb is kept as an alias)
 * artifacts under the workspace: task contracts, recorded evidence,
 * deployments, acceptance verdicts, and the live device target.
 */
import path from 'node:path';
import { isZhLocale, uiText } from './cli-locale.js';
import { listTaskRecords } from '@rdk-moss/tools/task-tools.js';
import { listEvidenceRecords, summarizeEvidence } from '@rdk-moss/tools/evidence-tools.js';
import { listDeploymentRecords } from '@rdk-moss/device/deployment.js';
import { formatDeviceTarget, resolveDefaultDeviceTarget } from '@rdk-moss/device/device-target.js';
import { listDeviceConnections } from '@rdk-moss/device/device-registry.js';
import { listAcceptanceVerdicts, readJsonlFile } from '@rdk-moss/core/task-runtime/artifacts.js';
import { formatSessionTimestamp } from './session-format.js';
import { listTaskStateSnapshots } from '@rdk-moss/core/task/task-store.js';
import type { TaskStateSnapshot } from '@rdk-moss/contracts/task-runtime.js';

export function renderTasksUsage(zh: boolean = isZhLocale()): string {
  if (zh) {
    return [
      '用法：',
      '  moss task artifacts [contracts|evidence|deployments|acceptance|device] [--json]',
      '',
      '  list          任务目标、状态和验收标准（默认）',
      '  evidence      已记录的证据（指标 / 期望 / 观测 / 结果）',
      '  deployments   部署生命周期记录',
      '  acceptance    验收裁决历史',
      '  device        解析出的设备目标与连接状态',
      '',
      '选项：',
      '  --json        机器可读输出',
      '',
      '示例：',
      '  moss artifacts',
      '  moss artifacts evidence --json',
    ].join('\n');
  }
  return [
    'Usage:',
    '  moss artifacts [contracts|evidence|deployments|acceptance|device] [--json]',
    '',
    '  list          task contracts with status and acceptance criteria (default)',
    '  evidence      recorded evidence records (metric / expected / observed / result)',
    '  deployments   deployment lifecycle records',
    '  acceptance    acceptance verdicts history',
    '  device        resolved device target and connection state',
    '',
    'Options:',
    '  --json        machine-readable output',
    '',
    'Examples:',
    '  moss artifacts',
    '  moss artifacts evidence --json',
  ].join('\n');
}

function taskStatusWord(status: string): string {
  if (!isZhLocale()) return status;
  switch (status) {
    case 'draft':
      return '草稿';
    case 'active':
      return '进行中';
    case 'accepted':
      return '已验收';
    case 'failed':
      return '失败';
    case 'abandoned':
      return '已放弃';
    case 'blocked':
      return '阻塞';
    case 'aborted':
      return '已中止';
    default:
      return status;
  }
}

function displayTaskStatus(snapshot: TaskStateSnapshot): string {
  if (snapshot.phase === 'draft') return snapshot.contractStatus;
  if (snapshot.outcome === 'aborted') return 'aborted';
  if (snapshot.statusView === 'completed') return snapshot.phase;
  if (snapshot.statusView === 'blocked') return 'blocked';
  return 'active';
}

/** Acceptance verdict word: PASS/FAIL/PARTIAL in en, 通过/未通过/部分 in zh. */
function verdictWord(verdict: string): string {
  if (!isZhLocale()) return verdict.toUpperCase();
  switch (verdict) {
    case 'pass':
      return '通过';
    case 'fail':
      return '未通过';
    case 'partial':
      return '部分';
    default:
      return verdict;
  }
}

/**
 * B332: artifacts/tasks JSON is one envelope so a consumer can tell what it
 * read (the delegated kinds used to print bare arrays).
 */
function emitArtifactsJson(kind: string, items: unknown): void {
  console.log(JSON.stringify({ schema: 'moss_artifacts.v1', kind, items }, null, 2));
}

export async function runTasksCommand(
  commandArgs: string[],
  workspace: string,
  options: { json?: boolean } = {}
): Promise<void> {
  const sub = commandArgs.find((a) => !a.startsWith('--')) ?? 'list';
  const json = options.json ?? commandArgs.includes('--json');
  const mossDir = path.join(workspace, '.moss');

  if (sub === 'list') {
    const tasks = await listTaskRecords(workspace, 50);
    if (json) {
      emitArtifactsJson('contracts', tasks);
      return;
    }
    if (tasks.length === 0) {
      console.log(
        uiText(
          'No task contracts in this workspace (agents create them with task_define).',
          '此工作区没有任务契约（代理用 task_define 创建）。'
        )
      );
      return;
    }
    console.log(
      uiText(
        'TASK ID                       STATUS     CRITERIA  GOAL',
        '任务标识                      状态       验收项    目标'
      )
    );
    console.log('─'.repeat(96));
    const snapshots = new Map(
      (await listTaskStateSnapshots(workspace)).map((snapshot) => [snapshot.taskId, snapshot])
    );
    for (const task of tasks) {
      const goal = task.goal.length > 42 ? `${task.goal.slice(0, 39)}…` : task.goal;
      const snapshot = snapshots.get(task.taskId);
      const status = snapshot ? displayTaskStatus(snapshot) : task.status;
      console.log(
        `${task.taskId.padEnd(30)} ${taskStatusWord(status).padEnd(10)} ${String(task.acceptanceCriteria.length).padStart(8)}  ${goal}`
      );
    }
    const evidence = await listEvidenceRecords(workspace, 1000);
    const summary = summarizeEvidence(evidence);
    const deployments = (await readJsonlFile<unknown>(path.join(mossDir, 'deployments.jsonl')))
      .length;
    const verdicts = (await readJsonlFile<unknown>(path.join(mossDir, 'acceptance.jsonl'))).length;
    console.log(
      uiText(
        `\n  evidence: ${summary.passed} pass / ${summary.failed} fail / ${summary.inconclusive} inconclusive` +
          ` · deployments: ${deployments} · acceptance verdicts: ${verdicts}`,
        `\n  证据：${summary.passed} 通过 / ${summary.failed} 失败 / ${summary.inconclusive} 无结论` +
          ` · 部署：${deployments} · 验收裁决：${verdicts}`
      )
    );
    return;
  }

  if (sub === 'evidence') {
    const records = await listEvidenceRecords(workspace, 200);
    if (json) {
      emitArtifactsJson('evidence', records);
      return;
    }
    if (records.length === 0) {
      console.log(
        uiText(
          'No evidence recorded (agents record it with record_evidence).',
          '没有记录证据（代理用 record_evidence 记录）。'
        )
      );
      return;
    }
    console.log('EVIDENCE                    RESULT        METRIC / OBSERVED');
    console.log('─'.repeat(96));
    for (const record of records) {
      const observed = record.observed === undefined ? '?' : String(record.observed).slice(0, 30);
      console.log(
        `${record.evidenceId.padEnd(28)} ${record.result.toUpperCase().padEnd(13)} ${record.metric}` +
          `${record.expected ? ` ${record.expected}` : ''} → ${observed}`
      );
    }
    return;
  }

  if (sub === 'deployments') {
    const records = await listDeploymentRecords(workspace, 50);
    if (json) {
      emitArtifactsJson('deployments', records);
      return;
    }
    if (records.length === 0) {
      console.log(
        uiText(
          'No deployments recorded (agents run device_deploy).',
          '没有部署记录（代理用 device_deploy 部署）。'
        )
      );
      return;
    }
    console.log('DEPLOYMENT                   DEVICE            STATUS     REMOTE PATH');
    console.log('─'.repeat(96));
    for (const record of records) {
      const remote =
        record.remotePath.length > 34 ? `…${record.remotePath.slice(-33)}` : record.remotePath;
      console.log(
        `${record.deploymentId.padEnd(28)} ${record.deviceId.padEnd(17)} ${record.status.toUpperCase().padEnd(10)} ${remote}`
      );
    }
    return;
  }

  if (sub === 'acceptance') {
    const verdicts = await listAcceptanceVerdicts(workspace, 500);
    if (json) {
      emitArtifactsJson('acceptance', verdicts);
      return;
    }
    if (verdicts.length === 0) {
      console.log(
        uiText(
          'No acceptance verdicts recorded (agents run task_acceptance).',
          '没有验收裁决记录（代理用 task_acceptance 验收）。'
        )
      );
      return;
    }
    console.log(
      uiText(
        'TASK ID                       VERDICT   UNMET  AT',
        '任务标识                      裁决      未满足 时间'
      )
    );
    console.log('─'.repeat(96));
    for (const verdict of [...verdicts].reverse()) {
      const at =
        Number.isFinite(verdict.acceptedAt) && verdict.acceptedAt > 0
          ? isZhLocale()
            ? formatSessionTimestamp(verdict.acceptedAt)
            : new Date(verdict.acceptedAt).toLocaleString()
          : uiText('unknown', '未知');
      console.log(
        `${verdict.taskId.padEnd(30)} ${verdictWord(verdict.verdict).padEnd(9)} ${String(verdict.unmetRequired ?? '?').padStart(5)}  ${at}`
      );
    }
    return;
  }

  if (sub === 'device') {
    const target = resolveDefaultDeviceTarget();
    const connections = listDeviceConnections();
    if (json) {
      emitArtifactsJson('device', { target, connections });
      return;
    }
    if (!target) {
      console.log(
        'No device target configured. Set MOSS_DEVICE_HOST (+ auth) in the environment or .env.'
      );
      return;
    }
    console.log(`device target : ${target.deviceId} (kind=${target.kind})`);
    console.log(`endpoint      : ${formatDeviceTarget(target)}`);
    console.log(
      `auth          : ${target.auth?.method === 'private-key' ? 'private key' : target.auth?.method === 'password' ? 'password (env)' : 'none configured'}`
    );
    if (connections.length === 0) {
      console.log('connection    : idle (connects on the first device tool call)');
    } else {
      for (const conn of connections) {
        console.log(
          `connection    : ${conn.target.deviceId} — ${conn.status} (execs: ${conn.execCount})` +
            (conn.lastError ? ` last error: ${conn.lastError}` : '')
        );
      }
    }
    return;
  }

  console.error(`Unknown tasks subcommand "${sub}".\n\n${renderTasksUsage()}`);
}
