/**
 * Durable (non-blocking) user questions.
 *
 * `ask_user_question` has two host shapes. The CLI blocks on
 * `ctx.askUserQuestion` until an answer exists; a request/response host (a web
 * UI that projects a question card from the tool call, lets the run end, and
 * receives the answer as the next request) has nothing to await, so blocking
 * would hide the tool or hang the run.
 *
 * In `userQuestionMode: 'deferred'` the tool yields through the existing tool
 * suspension contract instead: the call stays unresolved in the session with
 * this payload, `chat()` returns `stopReason: 'suspended'`, and the host
 * persists the question. The answer is submitted with
 * `MossAgent.answerUserQuestion`, which appends the canonical answer text as the
 * suspended call's tool result and resumes the run. There is no second question
 * channel and no blocking callback involved.
 *
 * These types are the serialized contract: the tool's continuation payload, the
 * parsed pending question a host reads, and the answer text the model receives.
 * They are pure data and pure formatting, so the tool and the SDK agent produce
 * byte-identical text.
 */

/** One selectable answer, as the model declared it. */
export interface UserQuestionOption {
  label: string;
  description?: string;
}

/** One question the host shows on a card and answers later. */
export interface DeferredUserQuestionPrompt {
  /** Optional stable id from the model. */
  id?: string;
  /** Optional short card header. */
  header?: string;
  question: string;
  /** Omitted for freeform-only answers. */
  options?: UserQuestionOption[];
  /** `true` when several options may be selected. */
  multiSelect: boolean;
}

/**
 * The continuation payload `ask_user_question` suspends with. Serialized into
 * the session's `tool_use.continuation.payload`, so a host that reloads a
 * session can recover the pending question without having watched the run.
 */
export type DeferredUserQuestionPayload = {
  /** Discriminator: a host can tell its pending question from any other suspended tool. */
  kind: 'moss.user_question.v1';
  /** ISO timestamp of the suspension. */
  askedAt: string;
  questions: DeferredUserQuestionPrompt[];
};

/**
 * One pending question as the host sees it: the persisted payload plus the
 * suspension identity the resume call needs.
 */
export type DeferredUserQuestion = DeferredUserQuestionPayload & {
  /** Continuation id of the suspended call (equal to the tool call id when known). */
  questionId: string;
  /** The suspended tool call id; required to resume the call. */
  toolCallId?: string;
};

/** One answered question, as the host submits it. */
export interface UserQuestionAnswer {
  question: string;
  answer: string;
}

/** The model-facing text when the user declined or the host submitted no answer. */
export const USER_QUESTION_DECLINED_MESSAGE =
  'User declined to answer the questions. Continue with the task using your best judgment, or ask different questions.';

/**
 * The model-facing answer text. It is exactly what the blocking path returns,
 * so a deferred host and the CLI give the model the same words.
 */
export function formatUserQuestionAnswerMessage(answers: readonly UserQuestionAnswer[]): string {
  const pairs = answers
    .filter(
      (entry) =>
        entry &&
        typeof entry.question === 'string' &&
        entry.question.trim().length > 0 &&
        typeof entry.answer === 'string'
    )
    .map((entry) => `"${entry.question.trim()}"="${entry.answer}"`);
  if (pairs.length === 0) return USER_QUESTION_DECLINED_MESSAGE;
  return (
    `User has answered your questions: ${pairs.join(', ')}. ` +
    `You can now continue with the user's answers in mind.`
  );
}

/**
 * Parse a persisted `tool_use.continuation.payload` back into the question
 * contract. Unknown or foreign payloads answer `undefined`; a host must not
 * treat any suspended tool as a question.
 */
export function parseDeferredUserQuestionPayload(
  payload: Record<string, unknown> | undefined
): DeferredUserQuestionPayload | undefined {
  if (!payload || payload.kind !== 'moss.user_question.v1') return undefined;
  const rawQuestions = Array.isArray(payload.questions) ? payload.questions : [];
  const questions: DeferredUserQuestionPrompt[] = [];
  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as {
      id?: unknown;
      header?: unknown;
      question?: unknown;
      options?: unknown;
      multiSelect?: unknown;
    };
    const question = typeof item.question === 'string' ? item.question.trim() : '';
    if (!question) continue;
    const options = Array.isArray(item.options)
      ? item.options
          .map((option) => {
            if (!option || typeof option !== 'object') return undefined;
            const { label, description } = option as { label?: unknown; description?: unknown };
            const text = typeof label === 'string' ? label.trim() : '';
            if (!text) return undefined;
            return {
              label: text,
              ...(typeof description === 'string' && description.trim()
                ? { description: description.trim() }
                : {}),
            };
          })
          .filter((option): option is UserQuestionOption => option !== undefined)
      : [];
    questions.push({
      question,
      ...(typeof item.id === 'string' && item.id.trim() ? { id: item.id.trim() } : {}),
      ...(typeof item.header === 'string' && item.header.trim()
        ? { header: item.header.trim() }
        : {}),
      ...(options.length > 0 ? { options } : {}),
      multiSelect: item.multiSelect === true,
    });
  }
  if (questions.length === 0) return undefined;
  return {
    kind: 'moss.user_question.v1',
    askedAt: typeof payload.askedAt === 'string' ? payload.askedAt : '',
    questions,
  };
}
