import {
  getBackgroundProcessOutputTail,
  type BackgroundProcSnapshot,
} from '@rdk-moss/core/tools/background-process-registry.js';
import { redactEgress } from '@rdk-moss/foundation/safety/tool-output-redact.js';

/** Multi-line system notice when a background process ends (TUI transcript / CLI stderr). */
export function formatBackgroundCompletionNotice(
  snap: BackgroundProcSnapshot,
  zh: boolean
): string {
  const ageSec = Math.round(((snap.endedAt ?? Date.now()) - snap.startedAt) / 1000);
  const tag = snap.label ? ` (${snap.label})` : '';
  const stopped = snap.status === 'killed';
  const signal = snap.signal ?? (stopped ? 'SIGTERM' : null);
  const exit = stopped
    ? zh
      ? `已终止，信号 ${signal}`
      : `killed signal ${signal}`
    : snap.status === 'error'
      ? `error: ${snap.errorMessage ?? 'unknown'}`
      : `exit ${snap.exitCode ?? '?'}${snap.signal ? ` signal ${snap.signal}` : ''}`;
  const head = stopped
    ? zh
      ? `后台已停止 ${snap.id}${tag} ${exit} · ${ageSec}s · ${snap.command}`
      : `Background stopped ${snap.id}${tag} ${exit} · ${ageSec}s · ${snap.command}`
    : zh
      ? `后台命令已结束 ${snap.id}${tag} [${snap.status}] ${exit} · ${ageSec}s · ${snap.command}`
      : `Background finished ${snap.id}${tag} [${snap.status}] ${exit} · ${ageSec}s · ${snap.command}`;
  let tail = '';
  try {
    tail = redactEgress(getBackgroundProcessOutputTail(snap.id, 6));
  } catch {
    tail = '';
  }
  if (!tail && snap.errorMessage) tail = snap.errorMessage;
  if (!tail) return redactEgress(head);
  const lines = tail
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-4);
  return redactEgress(
    [head, ...lines.map((l) => `  ${l.length > 120 ? `${l.slice(0, 119)}…` : l}`)].join('\n')
  );
}

/** One-line flash / compact status when a background process ends. */
export function formatBackgroundCompletionFlash(
  snap: Pick<BackgroundProcSnapshot, 'id' | 'status' | 'exitCode'> & {
    signal?: NodeJS.Signals | null;
  },
  zh: boolean
): string {
  if (snap.status === 'killed') {
    const signal = snap.signal ?? 'SIGTERM';
    return zh
      ? `后台已停止 ${snap.id}，已终止，信号 ${signal}`
      : `bg stopped ${snap.id} killed signal ${signal}`;
  }
  if (snap.status === 'error' || (snap.exitCode !== null && snap.exitCode !== 0)) {
    return zh
      ? `后台失败 ${snap.id} exit ${snap.exitCode ?? '?'}`
      : `bg failed ${snap.id} exit ${snap.exitCode ?? '?'}`;
  }
  return zh
    ? `后台完成 ${snap.id} exit ${snap.exitCode ?? 0}`
    : `bg done ${snap.id} exit ${snap.exitCode ?? 0}`;
}
