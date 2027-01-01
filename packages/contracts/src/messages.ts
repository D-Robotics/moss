/**
 * 领域消息模型 —— 全仓库共享内核。
 * 从 core/session/session-jsonl-types.ts 与 core/tools/tool-types.ts 归位而来，
 * 内容逐字保留（含 JSDoc），仅调整 import。
 */

import type { ToolDenial } from './tool-denial.js';

export type ToolResultOutcome = 'ok' | 'error' | 'denied' | 'blocked' | 'replayed' | 'suppressed';

/** Metadata observed by a tool. Only supply durable, non-secret identifiers. */
export interface ToolExecutionFacts {
  /** The runner rejected the plan before starting a test process. */
  checkPlanRejected?: true;
  /** Successful dispatch of a background job is not proof of its eventual exit. */
  backgroundId?: string;
  target?: string;
  version?: string;
  changes?: readonly {
    path: string;
    kind: string;
    source?: string;
    beforeVersion?: string;
    afterVersion?: string;
  }[];
  evidenceIds?: readonly string[];
  /** Per-toolchain facts. A filtered view never certifies the full project. */
  diagnosticChecks?: readonly {
    kind: 'typecheck' | 'lint' | 'test';
    status: 'passed' | 'failed' | 'blocked' | 'unknown';
    exitCode: number | null;
  }[];
}

export const TOOL_RECEIPT_STATES = [
  'succeeded',
  'failed',
  'not_executed',
  'denied',
  'cancelled',
  'timed_out',
  'unknown',
  'replayed',
] as const;

/** The initial dispatch and any later attempt or observation have separate journal keys. */
export function toolInvocationId(
  runId: string | undefined,
  turn: number | undefined,
  toolCallId: string,
  attempt = 0,
  observation = 0
) {
  return JSON.stringify([runId, turn, toolCallId, attempt, observation]);
}

/** A single terminal tool result, independent of rendered output or model text. */
export interface ToolExecutionReceipt extends ToolExecutionFacts {
  /** Stable across delivery surfaces, including history. */
  receiptId: string;
  schemaVersion: 1;
  runId: string;
  sessionKey: string;
  turn: number;
  taskId?: string;
  /** Intent revision captured before dispatch, when the run has a committed decision. */
  taskRevision?: number;
  /** Host command scope; missing fields are attested only by the initial input validator. */
  commandBinding?: {
    target: string;
    workspaceRef: string;
    missing?: readonly string[];
  };
  toolCallId: string;
  toolName: string;
  /** The tool implementation was entered. This does not imply a write or process start. */
  dispatched: boolean;
  /** Tool capability, even if this particular call was refused. */
  mutating: boolean;
  status: (typeof TOOL_RECEIPT_STATES)[number];
  durationMs: number;
  exitCode?: number | null;
  mutationOutcome?: 'unknown';
  /** Unknown means the command ran but its required report was unavailable. */
  verification?: 'passed' | 'failed' | 'blocked' | 'unknown';
  verificationTarget?: string;
  denial?: ToolDenial;
  errorCode?: string;
}

export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; alt?: string }
  | { type: 'resource'; uri: string; name?: string; mimeType?: string; text?: string };

export interface Message {
  role: 'user' | 'assistant';

  content: string | ContentBlock[];

  timestamp: number;

  thinking?: string[];

  /** Runtime metadata for projecting a truncated reply and its one-shot retry prompt. */
  outputLimit?: 'truncated' | 'continuation';

  /**
   * Model id the gateway reported for this assistant turn, when the response
   * included one. Absent on user messages and on providers that omit it.
   */
  model?: string;
}

export interface ContentBlock {
  /** Durable host continuation metadata; never included in provider tool inputs. */
  continuation?: {
    continuationId: string;
    payload?: Record<string, unknown>;
    runId?: string;
    turn?: number;
    taskId?: string;
    taskRevision?: number;
    mutating?: boolean;
  };
  type: 'text' | 'image' | 'tool_use' | 'tool_result';

  text?: string;

  data?: string;

  mimeType?: string;

  filename?: string;

  id?: string;

  name?: string;

  input?: Record<string, unknown>;

  tool_use_id?: string;

  content?: string;

  is_error?: boolean;

  outcome?: ToolResultOutcome;
  receipt?: ToolExecutionReceipt;

  /** A runner's result, independent of log text or presentation. */
  verification?: ToolExecutionReceipt['verification'];

  durationMs?: number;

  aborted?: { by: 'user' | 'timeout' };

  _synthetic?: 'missing_tool_result' | 'orphan_tool_use_repair';

  structuredContent?: ToolContentBlock[];

  /** Size of structured metadata replaced by Moss's own truncation notice. */
  _structuredContentTruncated?: number;
}

export const CURRENT_SESSION_VERSION = 3;

export interface SessionHeaderEntry {
  type: 'session';
  version: number;
  id: string;
  timestamp: string;
  cwd?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface MessageEntry extends SessionEntryBase {
  type: 'message';
  message: Message;
}

export interface CompactionEntry extends SessionEntryBase {
  type: 'compaction';
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
}

export type SessionEntry = MessageEntry | CompactionEntry;
export type SessionFileEntry = SessionHeaderEntry | SessionEntry;

export const COMPACTION_SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
export const COMPACTION_SUMMARY_SUFFIX = '\n</summary>';

export function createCompactionSummaryMessage(
  summary: string,
  timestamp?: string | number
): Message {
  const resolvedTimestamp =
    typeof timestamp === 'string'
      ? new Date(timestamp).getTime()
      : typeof timestamp === 'number'
        ? timestamp
        : Date.now();
  return {
    role: 'user',
    content: `${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTION_SUMMARY_SUFFIX}`,
    timestamp: Number.isFinite(resolvedTimestamp) ? resolvedTimestamp : Date.now(),
  };
}
