import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { TaskExecutionSupersededError } from '../task/task-execution-guard.js';
import type { TaskDecisionRejectionCode } from './task-decision-rejection.js';

const log = getRootLogger().child('agent:task-intent-repair');
const MAX_ROUNDS = 3;
const MAX_REQUESTS = 2 * MAX_ROUNDS;
const WINDOW_MS = 60_000;

class TaskDecisionRepairTimeout extends Error {}

export class TaskDecisionRepair {
  private readonly deadline = performance.now() + WINDOW_MS;
  private readonly controller = new AbortController();
  private readonly timer = setTimeout(() => this.expire(), WINDOW_MS);
  private rounds = 0;
  private requests = 0;
  private closed = false;
  private singleEnvelope = false;
  private lastRejection?: TaskDecisionRejectionCode;
  private field?: string;

  constructor(
    readonly inputSeq: number,
    private readonly readInputSeq: () => number
  ) {
    this.timer.unref();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get roundCount(): number {
    return this.rounds;
  }

  get envelopeOnly(): boolean {
    return this.singleEnvelope;
  }

  reject(runId: string, code: TaskDecisionRejectionCode, field?: string): void {
    this.field = field;
    this.lastRejection = code;
    this.singleEnvelope ||= code === 'duplicate';
    this.record(runId, code);
  }

  get timeoutEvidence() {
    if (!this.timedOut || !this.lastRejection) return;
    return {
      outcome: 'repair_timeout' as const,
      rejection: this.lastRejection,
      windowMs: WINDOW_MS,
      ...(this.field && { field: this.field }),
    };
  }

  get superseded(): boolean {
    return this.readInputSeq() !== this.inputSeq;
  }

  get timedOut(): boolean {
    return (
      this.signal.reason instanceof TaskDecisionRepairTimeout || performance.now() >= this.deadline
    );
  }

  get exhausted(): boolean {
    return this.rounds >= MAX_ROUNDS;
  }

  assertCurrent(): void {
    this.checkReplacement();
    if (this.timedOut) this.expire();
    this.signal.throwIfAborted();
    if (this.closed) throw new Error('Task decision repair is closed');
  }

  checkReplacement(): void {
    if (this.superseded) {
      this.controller.abort(new TaskExecutionSupersededError('Task decision repair superseded'));
      this.dispose();
    }
  }

  finishFailedTurn(runId: string, caller: AbortSignal) {
    if (caller.aborted) {
      this.record(runId, 'cancelled');
      return 'aborted_by_user';
    }
    if (this.superseded) {
      this.checkReplacement();
      this.record(runId, 'superseded');
      return 'superseded';
    }
    if (this.timedOut) {
      this.record(runId, 'repair_timeout');
      return 'task_intent_unresolved';
    }
    this.record(runId, 'provider_error');
  }

  record(
    runId: string,
    outcome:
      | TaskDecisionRejectionCode
      | 'dispatched'
      | 'fallback'
      | 'repair_timeout'
      | 'rounds_exhausted'
      | 'superseded'
      | 'cancelled'
      | 'provider_error'
      | 'recovered'
  ): void {
    log.info('task decision repair', {
      runId,
      inputSeq: this.inputSeq,
      round: this.rounds,
      requests: this.requests,
      elapsedMs: Math.round(performance.now() - (this.deadline - WINDOW_MS)),
      outcome,
      ...(this.field && { field: this.field }),
    });
  }

  forRequest(runId: string, abortSignal: AbortSignal) {
    let attempts = 0;
    const check = () => {
      abortSignal.throwIfAborted();
      this.assertCurrent();
    };
    const dispatch = (fallback: boolean) => {
      check();
      if (
        this.requests >= MAX_REQUESTS ||
        (fallback ? attempts !== 1 : attempts !== 0 || this.exhausted)
      ) {
        throw new Error('Task decision repair request limit reached');
      }
      if (!fallback) this.rounds++;
      attempts++;
      this.requests++;
      this.record(runId, fallback ? 'fallback' : 'dispatched');
    };
    const remainingMs = () => Math.max(0, Math.floor(this.deadline - performance.now()));
    return { check, dispatch, remainingMs, envelopeOnly: this.envelopeOnly };
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private expire(): void {
    this.controller.abort(new TaskDecisionRepairTimeout('Task decision repair timed out'));
  }
}
