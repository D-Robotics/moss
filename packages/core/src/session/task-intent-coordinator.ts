import type {
  ContextClaimDraft,
  ContextClaim,
  ContextCorrection,
} from '@rdk-moss/contracts/versioned-context.js';
import crypto from 'node:crypto';
import type {
  TaskIntentInput,
  TaskIntentReceipt,
  TaskIntentSnapshot,
  TurnDecision,
} from '@rdk-moss/contracts/task-intent.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import {
  TaskExecutionSupersededError,
  isTaskExecutionSupersededError,
  withTaskExecutionGuard,
} from '../task/task-execution-guard.js';
import { applyTaskRevision } from '../task/task-revision.js';
import { appendTaskEvent, getTaskStateSnapshot } from '../task/task-store.js';
import { listTaskRecords } from '../task-runtime/artifacts.js';
import { type SessionInbox, type SessionInboxEntry } from './session-inbox.js';
import { TaskDecisionRejection } from './task-decision-rejection.js';
import { applyIntentChanges, emptyTaskIntent, readTaskIntent } from './task-intent-state.js';

export interface TaskIntentBatch {
  snapshot: TaskIntentSnapshot;
  inputs: SessionInboxEntry[];
  taskRevision: number;
}

interface InboxPort {
  read(): SessionInbox;
  mutate<T>(operation: (inbox: SessionInbox) => T): T;
}

function pendingInputs(inbox: SessionInbox): SessionInboxEntry[] {
  return inbox
    .toEntries()
    .filter(({ intent }) => intent?.status === 'pending' || intent?.status === 'failed');
}

function finishInputs(
  inbox: SessionInbox,
  ids: string[],
  lastId: string | undefined,
  snapshot: TaskIntentSnapshot,
  status: TaskIntentReceipt['status']
): void {
  for (const { id, intent, metadata } of inbox.toEntries()) {
    if (!ids.includes(id) || !intent) continue;
    inbox.setIntent(id, {
      ...intent,
      status,
      revision: snapshot.revision,
      ...(id === lastId ? { snapshot } : {}),
    });
    if (metadata?.intentOnly) inbox.promote(id);
  }
}

function sameFields(a: TaskIntentSnapshot['state'], b: TaskIntentSnapshot['state']): boolean {
  return ['goal', 'target', 'executionSurface', 'constraints', 'responseRequirements'].every(
    (field) =>
      JSON.stringify(a[field as keyof typeof a]) === JSON.stringify(b[field as keyof typeof b])
  );
}

/** One journal for input receipt, effective intent, and retryable task projection. */
export class TaskIntentCoordinator {
  constructor(
    private readonly port: InboxPort,
    private readonly workspaceDir: string,
    private readonly context?: {
      correct(correction: ContextCorrection): void;
      hasRecordedCorrection(targetId: string, text: string): boolean;
      registerClaims(drafts: ContextClaimDraft[]): ContextClaim[];
      claimsActive(ids: string[]): boolean;
    }
  ) {}

  read(): TaskIntentSnapshot {
    return readTaskIntent(this.port.read().toEntries());
  }

  receipt(id: string): TaskIntentReceipt | undefined {
    const value = this.port
      .read()
      .toEntries()
      .find((entry) => entry.id === id)?.intent;
    if (!value) return undefined;
    return {
      status: value.status === 'projecting' ? 'pending' : value.status,
      ...(value.revision !== undefined || value.snapshot
        ? { revision: value.revision ?? value.snapshot?.revision }
        : {}),
    };
  }

  admit(
    input: TaskIntentInput,
    steering?: { runId: string; producer: Record<string, unknown> }
  ): SessionInboxEntry {
    if (!input.id.trim() || input.id.length > 240 || !input.text.trim()) {
      throw new MossError({
        code: ErrorCode.SESSION_PERSIST_FAILED,
        message: 'Invalid task input identity or text',
      });
    }
    return this.port.mutate((inbox) => {
      const previous = inbox.toEntries().find((entry) => entry.id === input.id);
      if (previous) {
        if (
          !previous.intent ||
          (previous.intent?.digest
            ? previous.intent.digest !==
              crypto.createHash('sha256').update(input.text).digest('hex')
            : previous.prompt !== input.text) ||
          (previous.intent.taskId && input.taskId && previous.intent.taskId !== input.taskId)
        ) {
          throw new MossError({
            code: ErrorCode.SESSION_PERSIST_FAILED,
            message: 'Task input identity conflicts with an existing input',
          });
        }
        if (!previous.intent.taskId && input.taskId && previous.intent.status === 'pending') {
          inbox.setIntent(previous.id, { ...previous.intent, taskId: input.taskId });
        }
        return previous;
      }
      const entry = inbox.admit({
        id: input.id,
        prompt: input.text,
        delivery: steering ? 'steer' : 'queue',
        metadata: steering ?? { intentOnly: true },
      });
      entry.intent = {
        status: 'pending',
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.invalidateTask ? { invalidateTask: true } : {}),
      };
      return entry;
    });
  }

  async capture(taskId?: string): Promise<TaskIntentBatch> {
    await this.recover();
    const inbox = this.port.read();
    const snapshot = readTaskIntent(inbox.toEntries());
    const inputs = structuredClone(pendingInputs(inbox));
    // A fresh host-unbound user turn must not revise the previous native task
    // implicitly, especially after it has completed. Engine turns carry taskId.
    const effectiveTaskId =
      taskId ??
      inputs.at(-1)?.intent?.taskId ??
      (inputs.length === 0 ? snapshot.taskId : undefined);
    if (!effectiveTaskId) delete snapshot.taskId;
    let taskRevision = 0;
    if (effectiveTaskId) {
      const task = await getTaskStateSnapshot(this.workspaceDir, effectiveTaskId);
      if (!task) throw new Error(`Task intent binding does not exist: ${effectiveTaskId}`);
      taskRevision = task.revision;
      if (snapshot.taskId !== effectiveTaskId) {
        const contract = (await listTaskRecords(this.workspaceDir, Number.MAX_SAFE_INTEGER)).find(
          (item) => item.taskId === effectiveTaskId
        );
        snapshot.state = {
          ...emptyTaskIntent().state,
          goal: task.goal,
          target: task.targetDeviceId ?? '',
          constraints: [...(contract?.constraints ?? [])],
        };
        snapshot.plan = [];
        snapshot.planDependsOn = [];
        snapshot.planId = '';
      }
      snapshot.taskId = effectiveTaskId;
    }
    // Any input admitted during awaited task reads is left for the next turn.
    return { snapshot, inputs, taskRevision };
  }

  assertCurrent(binding?: TaskIntentSnapshot, allowHold = false): void {
    const current = this.read();
    if (
      current.pending ||
      (binding &&
        (binding.revision !== current.revision ||
          binding.inputSeq !== current.inputSeq ||
          binding.planId !== current.planId)) ||
      (!allowHold &&
        (current.disposition !== 'execute' ||
          ((current.planDependsOn?.length ?? 0) > 0 &&
            !this.context?.claimsActive(current.planDependsOn!))))
    ) {
      throw new TaskExecutionSupersededError(
        'Task input changed or the current decision does not authorize execution'
      );
    }
  }

  assertBatchCurrent(batch: TaskIntentBatch, inbox = this.port.read()): TaskIntentSnapshot {
    const current = readTaskIntent(inbox.toEntries());
    if (
      current.revision !== batch.snapshot.revision ||
      current.inputSeq !== batch.snapshot.inputSeq ||
      current.processedSeq !== batch.snapshot.processedSeq ||
      JSON.stringify(pendingInputs(inbox).map((entry) => entry.id)) !==
        JSON.stringify(batch.inputs.map((entry) => entry.id))
    ) {
      throw new TaskExecutionSupersededError('A newer user input superseded this response');
    }
    return current;
  }

  settleReply(batch: TaskIntentBatch, retainPending: boolean): TaskIntentSnapshot {
    if (retainPending) return this.assertBatchCurrent(batch);
    return this.port.mutate((inbox) => {
      const current = this.assertBatchCurrent(batch, inbox);
      const snapshot: TaskIntentSnapshot = {
        ...current,
        processedSeq: current.inputSeq,
        pending: false,
        disposition: 'answer',
      };
      const ids = batch.inputs.map(({ id }) => id);
      finishInputs(inbox, ids, ids.at(-1), snapshot, 'replied');
      return snapshot;
    });
  }

  publishClaims(
    binding: TaskIntentSnapshot | undefined,
    drafts: ContextClaimDraft[]
  ): ContextClaim[] {
    if (!this.context) throw new Error('Context claims are unavailable');
    return this.port.mutate(() => {
      this.assertCurrent(binding, true);
      return this.context!.registerClaims(drafts);
    });
  }

  hasRecordedCorrection(targetId: string, text: string): boolean {
    return this.context?.hasRecordedCorrection(targetId, text) ?? false;
  }

  async commit(
    batch: TaskIntentBatch,
    decision: TurnDecision,
    beforeJournal?: () => void,
    afterJournal?: () => void
  ): Promise<TaskIntentSnapshot> {
    if (
      decision.baseRevision !== batch.snapshot.revision ||
      decision.inputSeq !== batch.snapshot.inputSeq ||
      JSON.stringify(decision.messageIds) !== JSON.stringify(batch.inputs.map((entry) => entry.id))
    ) {
      throw new TaskDecisionRejection(
        'invalid_field',
        'turn_decision does not match the captured user input.',
        decision.baseRevision !== batch.snapshot.revision
          ? 'baseRevision'
          : decision.inputSeq !== batch.snapshot.inputSeq
            ? 'inputSeq'
            : 'messageIds'
      );
    }
    const state = applyIntentChanges(batch.snapshot.state, decision.changes, batch.inputs);
    if (!state.goal && batch.inputs.length > 0) {
      state.goal = batch.inputs[0]!.prompt;
      state.sources.goal = [{ messageId: batch.inputs[0]!.id, quote: batch.inputs[0]!.prompt }];
    }
    const corrections = decision.contextCorrections ?? [];
    if (corrections.length && !this.context)
      throw new TaskDecisionRejection(
        'invalid_field',
        'Context corrections are unavailable.',
        'contextCorrections'
      );
    // A single observation can be corrected by several excerpts from the same input.
    // Validate all citations before invalidating the target (including a claim).
    const grouped = new Map<string, ContextCorrection>();
    for (const [index, correction] of corrections.entries()) {
      const input = batch.inputs.find((entry) => entry.id === correction.messageId);
      if (!input || !input.prompt.includes(correction.quote)) {
        throw new TaskDecisionRejection(
          'invalid_field',
          'Context corrections must cite an exact quote from pending user input.',
          `contextCorrections[${index}].${input ? 'quote' : 'messageId'}`
        );
      }
      const { messageId, targetId, quote } = correction;
      const key = JSON.stringify([messageId, targetId]);
      const prior = grouped.get(key);
      if (!prior) {
        grouped.set(key, { id: `intent:${messageId}:${targetId}`, targetId, text: quote });
        continue;
      }
      const quotes = prior.quotes ?? [prior.text];
      if (quotes.includes(quote)) continue;
      const source = batch.inputs.find((entry) => entry.id === messageId)!.prompt;
      prior.quotes = [...quotes, quote].sort(
        (a, b) => source.indexOf(a) - source.indexOf(b) || b.length - a.length
      );
      prior.text = prior.quotes.join('\n');
      if (prior.text.length > 8000)
        throw new TaskDecisionRejection(
          'invalid_field',
          'Use shorter citations for this correction.',
          `contextCorrections[${index}].quote`
        );
    }
    const changed =
      !sameFields(batch.snapshot.state, state) ||
      corrections.length > 0 ||
      batch.inputs.some((entry) => entry.intent?.invalidateTask);
    const snapshot: TaskIntentSnapshot = {
      ...batch.snapshot,
      state,
      revision: batch.snapshot.revision + (changed ? 1 : 0),
      processedSeq: decision.inputSeq,
      pending: false,
      disposition: decision.disposition,
      planId: decision.disposition === 'execute' ? crypto.randomUUID() : '',
      plan: [...decision.plan],
      planDependsOn: [...(decision.planDependsOn ?? [])],
    };
    const lastId = batch.inputs.at(-1)?.id;
    if (!lastId) throw new Error('No pending user input to commit');
    this.port.mutate((inbox) => {
      this.assertBatchCurrent(batch, inbox);
      beforeJournal?.();
      for (const correction of grouped.values()) {
        try {
          this.context?.correct(correction);
        } catch (error) {
          if (!(error instanceof MossError) || error.code !== ErrorCode.USER_INPUT_INVALID)
            throw error;
          throw new TaskDecisionRejection(
            'invalid_field',
            'Check contextCorrections.targetId against active assistant messages or claims and use a bounded source quote.',
            'contextCorrections'
          );
        }
      }
      if (snapshot.planDependsOn!.length && !this.context?.claimsActive(snapshot.planDependsOn!)) {
        throw new TaskDecisionRejection(
          'invalid_plan',
          'The new plan depends on an invalidated or unknown claim.'
        );
      }
      const last = inbox.toEntries().find((entry) => entry.id === lastId)!;
      // Publish the recovery journal before any asynchronous task projection.
      inbox.setIntent(lastId, {
        ...last.intent,
        status: 'projecting',
        snapshot,
        expectedTaskRevision: batch.taskRevision + (changed ? 1 : 0),
        ...(snapshot.taskId && changed
          ? {
              projection: {
                revisionId: `intent:${lastId}:${snapshot.revision}`,
                expectedRevision: batch.taskRevision,
                sourceMessageIds: decision.messageIds,
                changes: {
                  goal: state.goal,
                  ...(state.target ? { targetDeviceId: state.target } : {}),
                  constraints: [
                    ...state.constraints,
                    ...(state.executionSurface
                      ? [`Execution surface: ${state.executionSurface}`]
                      : []),
                    ...state.responseRequirements.map((item) => `Response requirement: ${item}`),
                  ],
                },
              },
            }
          : {}),
      });
    });
    afterJournal?.();
    await this.projectOrFail(lastId, decision.messageIds);
    return snapshot;
  }

  async recover(): Promise<void> {
    for (const entry of this.port.read().toEntries()) {
      if (entry.intent?.status === 'projecting') {
        const ids =
          entry.intent.projection?.sourceMessageIds ??
          this.port
            .read()
            .toEntries()
            .filter(
              (item) =>
                item.intent &&
                item.admittedSeq <= (entry.intent?.snapshot?.processedSeq ?? 0) &&
                item.intent.status === 'pending'
            )
            .map((item) => item.id);
        await this.projectOrFail(entry.id, [...new Set([...ids, entry.id])]);
      }
    }
  }

  private async projectOrFail(lastId: string, messageIds: string[]): Promise<void> {
    try {
      await this.finishProjection(lastId, messageIds);
    } catch (error) {
      if (
        error instanceof MossError &&
        !isTaskExecutionSupersededError(error) &&
        [
          ErrorCode.EXECUTION_STATE_INVALID,
          ErrorCode.EXECUTION_REVISION_CONFLICT,
          ErrorCode.USER_INPUT_INVALID,
        ].includes(error.code)
      ) {
        this.port.mutate((inbox) => {
          const entry = inbox.toEntries().find((item) => item.id === lastId);
          if (entry?.intent?.status === 'projecting')
            inbox.setIntent(lastId, { ...entry.intent, status: 'failed' });
        });
      }
      throw error;
    }
  }

  private async finishProjection(lastId: string, messageIds: string[]): Promise<void> {
    const entry = this.port
      .read()
      .toEntries()
      .find((item) => item.id === lastId);
    const intent = entry?.intent;
    const snapshot = intent?.snapshot;
    if (!intent || intent.status !== 'projecting' || !snapshot) return;
    if (snapshot.taskId) {
      const task = intent.projection
        ? await applyTaskRevision(this.workspaceDir, snapshot.taskId, intent.projection)
        : await getTaskStateSnapshot(this.workspaceDir, snapshot.taskId);
      if (!task) throw new Error('Task intent projection lost its native task');
      if (task.revision !== intent.expectedTaskRevision)
        throw new MossError({
          code: ErrorCode.EXECUTION_REVISION_CONFLICT,
          message: 'The native task changed while the intent was being projected',
        });
      const current = this.read();
      if (
        snapshot.disposition === 'execute' &&
        current.inputSeq === snapshot.inputSeq &&
        current.planId === snapshot.planId &&
        (!intent.projection || task.revision === intent.projection.expectedRevision + 1)
      ) {
        await withTaskExecutionGuard(
          () => {
            const latest = this.read();
            if (latest.inputSeq !== snapshot.inputSeq || latest.planId !== snapshot.planId) {
              throw new TaskExecutionSupersededError('A newer input superseded the projected plan');
            }
          },
          () =>
            appendTaskEvent(
              this.workspaceDir,
              snapshot.taskId!,
              task.needsReplan || ['draft', 'understanding', 'planning'].includes(task.phase)
                ? 'plan_ready'
                : 'plan_step_updated',
              {
                taskRevision: task.revision,
                steps: snapshot.plan.map((title, index) => ({
                  stepId: `${snapshot.planId}:${index}`,
                  title,
                  status: 'pending',
                })),
              }
            )
        );
      }
    }
    const status = snapshot.disposition === 'clarify' ? 'needs_clarification' : 'committed';
    this.port.mutate((inbox) => finishInputs(inbox, messageIds, lastId, snapshot, status));
  }
}
