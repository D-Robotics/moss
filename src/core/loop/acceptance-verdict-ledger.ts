import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';

export type RecordedAcceptanceVerdict = 'pass' | 'fail' | 'partial';

export interface AcceptanceVerdictReceipt {
  verdict: RecordedAcceptanceVerdict;
  recordedAt: number;
}

const MAX_ACCEPTANCE_VERDICTS = 1000;
const receipts = new Map<string, AcceptanceVerdictReceipt>();

function receiptKey(sessionKey: string, runId: string): string {
  return JSON.stringify([sessionKey, runId]);
}

/** Record a host-observed acceptance result for the completion gate of one live run. */
export function recordAcceptanceVerdict(
  sessionKey: string,
  runId: string,
  verdict: RecordedAcceptanceVerdict
): void {
  if (!sessionKey.trim() || !runId.trim()) {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Acceptance verdict recording requires a sessionKey and runId',
    });
  }
  if (!['pass', 'fail', 'partial'].includes(verdict)) {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Acceptance verdict must be pass, fail, or partial',
    });
  }
  const key = receiptKey(sessionKey, runId);
  receipts.delete(key);
  receipts.set(key, { verdict, recordedAt: Date.now() });
  while (receipts.size > MAX_ACCEPTANCE_VERDICTS) {
    const oldest = receipts.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    receipts.delete(oldest);
  }
}

export function readAcceptanceVerdict(
  sessionKey: string,
  runId: string
): AcceptanceVerdictReceipt | undefined {
  const receipt = receipts.get(receiptKey(sessionKey, runId));
  return receipt ? { ...receipt } : undefined;
}
