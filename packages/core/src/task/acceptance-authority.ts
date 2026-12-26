import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { VerdictProvider, TaskVerdict } from './verdict.js';
import { TaskExecutionSupersededError } from './task-execution-guard.js';
import { ACCEPTANCE_COMMAND_NOTE_KIND } from '@rdk-moss/contracts/task-runtime.js';
import type { TaskEvent } from '@rdk-moss/contracts/task-runtime.js';
import { appendTaskEvent, listTaskEvents } from './task-store.js';

/**
 * The persisted external oracle survives resume and agent-driven acceptance.
 * A failed run used to be unrecoverable when the command itself was wrong: the
 * oracle lived only in `task_created`, so `resume` kept replaying the broken
 * command. The latest `note{kind:"acceptance_command"}` now overrides it.
 */
export function acceptanceCommandFromEvents(events: readonly TaskEvent[]): string | undefined {
  return acceptanceSource(events).command;
}

/** A replan keeps the saved command but retires checks already in flight. */
export function acceptanceSource(events: readonly TaskEvent[]) {
  let eventId: string | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type === 'replanning_started') eventId ??= event.eventId;
    if (
      event.type !== 'task_created' &&
      !(event.type === 'note' && event.data?.kind === ACCEPTANCE_COMMAND_NOTE_KIND)
    )
      continue;
    if (event.type === 'task_created') eventId ??= event.eventId;
    const command = event.data?.acceptanceCommand;
    if (typeof command === 'string' && command.trim())
      return { command: command.trim(), eventId: eventId ?? event.eventId };
  }
  return { command: undefined, eventId };
}

/**
 * Record a corrected oracle on the timeline (append-only: the original command
 * and the reason it was replaced stay auditable).
 */
export async function setPersistedAcceptanceCommand(
  workspaceDir: string,
  taskId: string,
  command: string
): Promise<string | undefined> {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  await appendTaskEvent(workspaceDir, taskId, 'note', {
    kind: ACCEPTANCE_COMMAND_NOTE_KIND,
    acceptanceCommand: trimmed,
  });
  return trimmed;
}

export async function persistedAcceptanceCommand(
  workspaceDir: string,
  taskId: string
): Promise<string | undefined> {
  return acceptanceCommandFromEvents(await listTaskEvents(workspaceDir, taskId));
}

export interface TurnChecks {
  edited?: boolean;
  failure?: TaskVerdict;
}

interface TurnAuthority {
  checks: TurnChecks;
  workspaceDir: string;
  taskId: string;
  provider: VerdictProvider;
  command?: string;
  signal?: AbortSignal;
}

const authorities = new AsyncLocalStorage<TurnAuthority & { closed: boolean }>();

/** Only the task engine that observed this edit can take over verification. */
export function pendingCommandCheck(workspaceDir?: string, taskId?: string): boolean {
  const turn = authorities.getStore();
  if (!turn?.command?.trim() || turn.closed || turn.taskId !== taskId || !workspaceDir)
    return false;
  return (
    !!turn.checks.edited && !turn.checks.failure && !path.relative(turn.workspaceDir, workspaceDir)
  );
}

/** Scope the live authority, never a prior verdict, to one engine turn. */
export async function withTurnAuthority<T>(
  binding: TurnAuthority,
  run: () => Promise<T>
): Promise<T> {
  const scope = { ...binding, closed: false };
  try {
    return await authorities.run(scope, run);
  } finally {
    scope.closed = true;
  }
}

export async function assertCurrentCommand(workspaceDir: string, taskId: string, command?: string) {
  assertSavedCommand(await persistedAcceptanceCommand(workspaceDir, taskId), command);
}

export function assertSavedCommand(saved: string | undefined, command?: string) {
  if (command?.trim() !== saved)
    throw new TaskExecutionSupersededError('Acceptance command changed.');
}

export async function turnAuthority(workspaceDir: string, taskId: string) {
  const active = authorities.getStore();
  if (
    active &&
    (active.closed || path.relative(active.workspaceDir, workspaceDir) || active.taskId !== taskId)
  )
    throw new TaskExecutionSupersededError('Acceptance outside the current task.');
  if (active) await assertCurrentCommand(workspaceDir, taskId, active.command);
  return active;
}

/** A later write invalidates the previous failed check. Never cache a pass. */
export function noteTaskEdit(taskId: string): void {
  const active = authorities.getStore();
  if (!active || active.closed || active.taskId !== taskId) return;
  active.checks.edited = true;
  active.checks.failure = undefined;
}
