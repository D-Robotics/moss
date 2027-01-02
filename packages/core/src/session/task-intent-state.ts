import { TaskDecisionRejection } from './task-decision-rejection.js';
import type {
  TaskIntentChange,
  TaskIntentSnapshot,
  TaskIntentState,
  TurnDecision,
} from '@rdk-moss/contracts/task-intent.js';
import type { SessionInboxEntry } from './session-inbox.js';

/** Persistence is a trust boundary too: malformed receipts must never unlock actions. */
export function validatePersistedTaskIntent(input: unknown): void {
  const value = record(input);
  const integer = (item: unknown): boolean => Number.isSafeInteger(item) && Number(item) >= 0;
  if (
    !['pending', 'projecting', 'replied', 'committed', 'needs_clarification', 'failed'].includes(
      String(value.status)
    ) ||
    (value.invalidateTask !== undefined && typeof value.invalidateTask !== 'boolean') ||
    (value.taskId !== undefined && typeof value.taskId !== 'string') ||
    (value.revision !== undefined && !integer(value.revision)) ||
    (value.expectedTaskRevision !== undefined && !integer(value.expectedTaskRevision)) ||
    (value.digest !== undefined &&
      (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)))
  ) {
    throw new Error('Invalid persisted task intent receipt');
  }
  if (value.status === 'projecting' && (!value.snapshot || !integer(value.expectedTaskRevision))) {
    throw new Error('Incomplete persisted task intent projection');
  }
  if (value.snapshot !== undefined) {
    const snapshot = record(value.snapshot);
    const state = record(snapshot.state);
    if (
      !['revision', 'inputSeq', 'processedSeq'].every((key) => integer(snapshot[key])) ||
      Number(snapshot.processedSeq) > Number(snapshot.inputSeq) ||
      !['answer', 'execute', 'clarify', 'cancel'].includes(String(snapshot.disposition)) ||
      typeof snapshot.pending !== 'boolean' ||
      typeof snapshot.planId !== 'string' ||
      (snapshot.taskId !== undefined && typeof snapshot.taskId !== 'string') ||
      !['goal', 'target', 'executionSurface'].every((key) => typeof state[key] === 'string')
    ) {
      throw new Error('Invalid persisted task intent snapshot');
    }
    strings(snapshot.plan, 'persisted plan', 32);
    if (snapshot.planDependsOn !== undefined)
      strings(snapshot.planDependsOn, 'persisted plan dependencies', 32);
    strings(state.constraints, 'persisted constraints', Number.MAX_SAFE_INTEGER);
    strings(state.responseRequirements, 'persisted response requirements', Number.MAX_SAFE_INTEGER);
    if (state.constraintSources !== undefined) {
      for (const [constraint, source] of Object.entries(record(state.constraintSources))) {
        const citation = record(source);
        if (
          !(state.constraints as string[]).includes(constraint) ||
          typeof citation.messageId !== 'string' ||
          !citation.messageId ||
          typeof citation.quote !== 'string' ||
          !citation.quote
        )
          throw new Error('Invalid persisted task constraint source');
      }
    }
    for (const sources of Object.values(record(state.sources))) {
      if (
        !Array.isArray(sources) ||
        !sources.every(
          (source) =>
            source && typeof source.messageId === 'string' && typeof source.quote === 'string'
        )
      ) {
        throw new Error('Invalid persisted task intent sources');
      }
    }
  }
  if (value.projection !== undefined) {
    const projection = record(value.projection);
    const changes = record(projection.changes);
    if (
      typeof projection.revisionId !== 'string' ||
      !integer(projection.expectedRevision) ||
      (changes.goal !== undefined && typeof changes.goal !== 'string') ||
      (changes.targetDeviceId !== undefined && typeof changes.targetDeviceId !== 'string')
    ) {
      throw new Error('Invalid persisted native task projection');
    }
    strings(projection.sourceMessageIds, 'projection messageIds', 500);
    if (changes.constraints !== undefined)
      strings(changes.constraints, 'projection constraints', Number.MAX_SAFE_INTEGER);
  }
}

export function emptyTaskIntent(): TaskIntentSnapshot {
  return {
    revision: 0,
    inputSeq: 0,
    processedSeq: 0,
    state: {
      goal: '',
      target: '',
      executionSurface: '',
      constraints: [],
      responseRequirements: [],
      sources: {},
    },
    planId: '',
    plan: [],
    disposition: 'answer',
    pending: false,
  };
}

export function readTaskIntent(entries: readonly SessionInboxEntry[]): TaskIntentSnapshot {
  const latest = entries
    .filter((entry) => entry.intent?.snapshot && entry.intent.status !== 'failed')
    .at(-1)?.intent?.snapshot;
  const snapshot = latest ? structuredClone(latest) : emptyTaskIntent();
  snapshot.inputSeq = Math.max(0, ...entries.filter((e) => e.intent).map((e) => e.admittedSeq));
  snapshot.pending = entries.some(
    (entry) => entry.intent && ['pending', 'projecting', 'failed'].includes(entry.intent.status)
  );
  return snapshot;
}

function record(value: unknown, path = 'turn_decision'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TaskDecisionRejection('invalid_field', 'Expected an object.', path);
  }
  return value as Record<string, unknown>;
}

function strings(value: unknown, name: string, limit: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length > limit ||
    !value.every((item) => typeof item === 'string' && item.trim() && item.length <= 4000)
  ) {
    throw new TaskDecisionRejection(
      name === 'messageIds' ? 'invalid_field' : 'invalid_plan',
      `Invalid ${name}.`,
      name === 'messageIds' ? name : undefined
    );
  }
  return value as string[];
}

export function parseTurnDecision(input: unknown, normalizeQuoted = false): TurnDecision {
  const value = record(input);
  const dispositions = ['answer', 'execute', 'clarify', 'cancel'];
  if (!Number.isSafeInteger(value.baseRevision) || (value.baseRevision as number) < 0)
    throw new TaskDecisionRejection(
      'invalid_field',
      'Expected a non-negative integer.',
      'baseRevision'
    );
  if (!Number.isSafeInteger(value.inputSeq) || (value.inputSeq as number) < 1)
    throw new TaskDecisionRejection('invalid_field', 'Expected a positive integer.', 'inputSeq');
  if (typeof value.disposition !== 'string' || !dispositions.includes(value.disposition))
    throw new TaskDecisionRejection(
      'invalid_field',
      'Choose answer, execute, clarify or cancel.',
      'disposition'
    );
  if (!Array.isArray(value.changes) || value.changes.length > 64)
    throw new TaskDecisionRejection('invalid_field', 'Expected at most 64 changes.', 'changes');
  const problems: string[] = [];
  let firstInvalid: string | undefined;
  function problem(field: string, detail: string) {
    firstInvalid ??= field;
    if (problems.length < 6) problems.push(field + ' ' + detail);
  }
  const changes = value.changes.map((raw, index): TaskIntentChange => {
    const location = `changes[${index}]`;
    let item = record(raw, location);
    const scalar =
      typeof item.field === 'string' && ['goal', 'target', 'executionSurface'].includes(item.field);
    const list =
      typeof item.field === 'string' &&
      ['constraints', 'responseRequirements'].includes(item.field);
    if (normalizeQuoted && typeof item.quote === 'string' && item.quote.trim()) {
      if (scalar && item.operation === 'add') item = { ...item, operation: 'set' };
      if (list && item.operation === 'set') item = { ...item, operation: 'add' };
    }
    if (!scalar && !list) problem(`${location}.field`, 'must name a task intent field');
    if (
      (scalar && item.operation !== 'set') ||
      (list && item.operation !== 'add' && item.operation !== 'remove')
    ) {
      problem(`${location}.operation`, 'lists require add/remove, scalars require set');
    }
    for (const key of ['value', 'messageId', 'quote']) {
      if (typeof item[key] !== 'string' || !(item[key] as string).trim()) {
        problem(`${location}.${key}`, 'must be a non-empty string');
      } else if (key !== 'messageId' && (item[key] as string).length > 4000) {
        problem(`${location}.${key}`, 'must contain at most 4000 characters');
      }
    }
    return item as unknown as TaskIntentChange;
  });
  const rawCorrections = value.contextCorrections ?? [];
  if (!Array.isArray(rawCorrections) || rawCorrections.length > 16)
    throw new TaskDecisionRejection(
      'invalid_field',
      'Invalid context corrections.',
      'contextCorrections'
    );
  const contextCorrections = rawCorrections.map((raw, index) => {
    const path = `contextCorrections[${index}]`;
    const item = record(raw, path);
    for (const key of ['targetId', 'messageId', 'quote']) {
      const part = item[key];
      if (typeof part !== 'string' || !part.trim() || part.length > 4000)
        throw new TaskDecisionRejection(
          'invalid_field',
          'Invalid context correction source.',
          `${path}.${key}`
        );
    }
    return {
      targetId: item.targetId as string,
      messageId: item.messageId as string,
      quote: item.quote as string,
    };
  });
  if (problems.length)
    throw new TaskDecisionRejection('invalid_field', problems.join('. '), firstInvalid);
  const plan = strings(value.plan, 'plan', 32);
  if (value.disposition === 'execute' && plan.length === 0) {
    throw new TaskDecisionRejection('invalid_plan', 'execute requires a non-empty plan.');
  }
  if (value.disposition !== 'execute' && plan.length > 0) {
    throw new TaskDecisionRejection(
      'invalid_plan',
      `For ${value.disposition}, put the reply in answer.`
    );
  }
  return {
    baseRevision: value.baseRevision as number,
    inputSeq: value.inputSeq as number,
    messageIds: strings(value.messageIds, 'messageIds', 500),
    changes,
    ...(contextCorrections.length ? { contextCorrections } : {}),
    disposition: value.disposition as TurnDecision['disposition'],
    plan,
    ...(value.planDependsOn === undefined
      ? {}
      : { planDependsOn: strings(value.planDependsOn, 'plan dependencies', 32) }),
  };
}

export function applyIntentChanges(
  current: TaskIntentState,
  changes: readonly TaskIntentChange[],
  inputs: readonly SessionInboxEntry[]
): TaskIntentState {
  const state = structuredClone(current);
  for (const [index, change] of changes.entries()) {
    const source = inputs.find((entry) => entry.id === change.messageId);
    if (!source || !source.prompt.includes(change.quote)) {
      throw new TaskDecisionRejection(
        'invalid_field',
        'Task changes must cite an exact quote from a pending user input.',
        `changes[${index}].${source ? 'quote' : 'messageId'}`
      );
    }
    const citation = { messageId: change.messageId, quote: change.quote };
    if (change.field === 'constraints') {
      if (change.operation === 'add')
        state.constraintSources = { ...state.constraintSources, [change.value]: citation };
      else if (state.constraintSources) delete state.constraintSources[change.value];
    }
    if (change.field === 'constraints' || change.field === 'responseRequirements') {
      const values = state[change.field];
      if (change.operation === 'add') {
        if (!values.includes(change.value)) values.push(change.value);
      } else {
        state[change.field] = values.filter((value) => value !== change.value);
      }
    } else {
      state[change.field] = change.value;
    }
    (state.sources[change.field] ??= []).push(citation);
  }
  return state;
}

export const turnDecisionSchema = {
  type: 'object' as const,
  properties: {
    baseRevision: { type: 'integer' },
    inputSeq: { type: 'integer' },
    messageIds: { type: 'array', items: { type: 'string' } },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: {
            type: 'string',
            enum: ['goal', 'target', 'executionSurface', 'constraints', 'responseRequirements'],
          },
          operation: {
            type: 'string',
            enum: ['set', 'add', 'remove'],
            description:
              'goal, target, executionSurface: set only. constraints, responseRequirements: add or remove only.',
          },
          value: { type: 'string' },
          messageId: { type: 'string' },
          quote: { type: 'string' },
        },
        required: ['field', 'operation', 'value', 'messageId', 'quote'],
        additionalProperties: false,
      },
    },
    contextCorrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          targetId: { type: 'string' },
          messageId: { type: 'string' },
          quote: { type: 'string' },
        },
        required: ['targetId', 'messageId', 'quote'],
        additionalProperties: false,
      },
    },
    disposition: {
      type: 'string',
      enum: ['answer', 'execute', 'clarify', 'cancel'],
      description:
        'answer settles an amendment or correction without further tools. execute continues with tools, including read-only search or lookup, and requires a concrete plan; it does not grant tool permissions. clarify asks for missing user information; cancel stops.',
    },
    plan: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Required and non-empty for execute, including read-only search or lookup. For answer, clarify and cancel use an empty array.',
    },
    planDependsOn: { type: 'array', items: { type: 'string' } },
  },
  required: ['baseRevision', 'inputSeq', 'messageIds', 'changes', 'disposition', 'plan'],
  additionalProperties: false,
};

/** The session runtime already captured the receipt envelope for this model request. */
export const versionedTurnDecisionSchema = {
  type: 'object' as const,
  properties: {
    disposition: turnDecisionSchema.properties.disposition,
    contextCorrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          targetId: {
            type: 'string',
            description: 'ID of the superseded assistant conclusion or active claim.',
          },
          quote: {
            type: 'string',
            description: 'Copy an exact substring from the pending user correction.',
          },
          messageId: {
            type: 'string',
            description: 'Only needed when the same quote occurs in multiple pending user inputs.',
          },
        },
        required: ['targetId', 'quote'],
        additionalProperties: false,
      },
    },
    changes: {
      ...turnDecisionSchema.properties.changes,
      description: 'Omit unless amending task fields, including when executing a read-only lookup.',
      items: {
        ...turnDecisionSchema.properties.changes.items,
        properties: {
          ...turnDecisionSchema.properties.changes.items.properties,
          messageId: {
            type: 'string',
            description: 'Omit when the quote uniquely matches one pending user input.',
          },
          quote: {
            type: 'string',
            description:
              'Exact words of the pending input authorizing this amendment. For a removal, quote the new instruction, never the older restriction.',
          },
        },
        required: ['field', 'operation', 'value', 'quote'],
      },
    },
    plan: {
      ...turnDecisionSchema.properties.plan,
      description:
        'Required and non-empty for execute, including read-only search or lookup. For answer, clarify and cancel omit plan or use an empty array.',
    },
    planDependsOn: turnDecisionSchema.properties.planDependsOn,
    answer: {
      type: 'string',
      description:
        'Reply accompanying a task change, clarification or cancellation. Ordinary answers belong in assistant text outside this tool. If tools are still needed, choose execute with a plan.',
    },
  },
  required: ['disposition'],
  additionalProperties: false,
};

export const readOnlyTurnDecisionSchema = {
  ...versionedTurnDecisionSchema,
  properties: {
    disposition: { type: 'string', enum: ['answer', 'clarify', 'cancel'] },
    answer: {
      type: 'string',
      description: 'Only supply the reply when there is no new correction.',
    },
    contextCorrections: {
      type: 'array',
      items: {
        ...versionedTurnDecisionSchema.properties.contextCorrections.items,
        required: ['targetId'],
      },
    },
  },
};
