/**
 * ask_user_question — Claude Code / Grok AskUserQuestion parity.
 *
 * Presents structured multiple-choice (or freeform) questions to the user via
 * the CLI approval asker channel so the agent can disambiguate requirements
 * before implementing. In non-interactive runs, returns a clear error so the
 * model continues with best judgment rather than hanging.
 */
import { randomUUID } from 'node:crypto';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import { getUserQuestionAsker } from '@rdk-moss/core/tools/user-question-asker.js';
import { suspendToolCall } from '@rdk-moss/core/tools/tool-suspension.js';
import {
  USER_QUESTION_DECLINED_MESSAGE,
  formatUserQuestionAnswerMessage,
  type DeferredUserQuestionPayload,
  type UserQuestionAnswer,
} from '@rdk-moss/contracts/user-question.js';

/**
 * A question the user cannot see must not block. Non-interactive runs (no
 * stdin TTY) return immediately even if a waiting asker was installed.
 */
export function userQuestionIsVisible(stdinIsTTY: boolean): boolean {
  return stdinIsTTY;
}

const NON_INTERACTIVE_QUESTION =
  'Error: interactive questions are unavailable in this non-interactive run. ' +
  'Continue with your best judgment and state assumptions explicitly. Do not wait for the user.';

export interface AskUserQuestionOption {
  label: string;
  description?: string;
}

export interface AskUserQuestionItem {
  question: string;
  options?: AskUserQuestionOption[];
  multi_select?: boolean;
}

function formatQuestionPrompt(q: AskUserQuestionItem, index: number, total: number): string {
  const header = total > 1 ? `[question ${index + 1}/${total}] ${q.question}` : q.question;
  if (!q.options || q.options.length === 0) {
    return `${header}\n(Type your answer and press Enter)`;
  }
  const lines = q.options.flatMap((opt, i) => [
    `  ${i + 1}. ${opt.label}`,
    ...(opt.description ? [`     ${opt.description}`] : []),
  ]);
  const multi = q.multi_select
    ? '\nEnter one or more numbers separated by commas, or free text.'
    : '\nEnter a number, or free text for "Other".';
  return `${header}\n${lines.join('\n')}${multi}`;
}

function resolveChoice(
  raw: string,
  options: AskUserQuestionOption[] | undefined,
  multi: boolean
): string {
  const text = raw.trim();
  if (!options || options.length === 0) return text || '(empty)';
  if (multi) {
    const parts = text.split(/[,;\s]+/).filter(Boolean);
    const labels: string[] = [];
    for (const p of parts) {
      const n = Number(p);
      if (Number.isFinite(n) && n >= 1 && n <= options.length) {
        labels.push(options[n - 1]!.label);
      } else {
        labels.push(p);
      }
    }
    return labels.length > 0 ? labels.join(', ') : text;
  }
  const n = Number(text);
  if (Number.isFinite(n) && n >= 1 && n <= options.length) {
    return options[n - 1]!.label;
  }
  return text || '(empty)';
}

/**
 * `questions[]` is the declared shape. A single question arrives at the top
 * level from models trained on the Cursor-style ask tool; accepting it costs
 * nothing and saves the turn that `questions array is empty` used to burn.
 * The alias stays undeclared on purpose: the tool payload has a byte budget
 * and models that follow the schema never need it.
 */
function collectQuestions(input: Record<string, unknown>): unknown[] {
  if (Array.isArray(input.questions)) return input.questions;
  if (typeof input.question === 'string' && input.question.trim()) {
    return [
      {
        question: input.question,
        ...(Array.isArray(input.options) ? { options: input.options } : {}),
        ...(input.multi_select !== undefined ? { multi_select: input.multi_select } : {}),
      },
    ];
  }
  return [];
}

export const askUserQuestionTool: Tool = {
  name: 'ask_user_question',
  description:
    "Ask 1–3 structured questions when the user's answer would change the approach. Do not ask permission to continue a plan you already chose. Put a recommended option first and mark it (Recommended). Not for small talk or for confirming an obvious next step.",
  metadata: {
    leanDescription:
      'Ask 1-3 structured questions when the answer changes the approach. Not for permission.',
    classification: { discovery: true },
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
    retainResult: true,
    requiresUserQuestion: true,
    // A deferred host yields the turn instead of answering in-process; the loop
    // must honour the suspension and never replay a question from its cache.
    canSuspend: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        description: 'One or more questions (prefer ≤3).',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The question text shown to the user' },
            options: {
              type: 'array',
              description: 'Optional choices. Omit for freeform-only answers.',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['label'],
              },
            },
            multi_select: {
              type: 'boolean',
              description: 'Allow selecting multiple options (default false)',
            },
          },
          required: ['question'],
        },
      },
    },
    required: ['questions'],
  },
  async execute(input, ctx) {
    const raw = collectQuestions(input as Record<string, unknown>);
    if (raw.length === 0) {
      return (
        'Error: no questions to ask. Pass questions: [{question, options?: [{label}]}] ' +
        '(a single top-level {question, options} also works).'
      );
    }
    if (raw.length > 5)
      return 'Error: too many questions (max 5). Ask the highest-priority ones first.';

    const questions: AskUserQuestionItem[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const question = String((item as AskUserQuestionItem).question ?? '').trim();
      if (!question) continue;
      const optionsRaw = Array.isArray((item as AskUserQuestionItem).options)
        ? (item as AskUserQuestionItem).options!
        : [];
      const options = optionsRaw
        .map((o) => ({
          label: String(o?.label ?? '')
            .trim()
            .slice(0, 120),
          description: o?.description ? String(o.description).trim().slice(0, 200) : undefined,
        }))
        .filter((o) => o.label);
      questions.push({
        question: question.slice(0, 400),
        options: options.length > 0 ? options : undefined,
        multi_select: (item as AskUserQuestionItem).multi_select === true,
      });
    }
    if (questions.length === 0) return 'Error: no valid questions provided.';

    // Deferred host (request/response UI): yield the run with the question as
    // the suspended call's payload. The host shows the card, persists the
    // question, and submits the answer on the next run through
    // MossAgent.answerUserQuestion — there is no in-process answer to await.
    if (ctx.userQuestionMode === 'deferred') {
      const asks = questions.map((item) => ({
        question: item.question,
        ...(item.options && item.options.length > 0 ? { options: item.options } : {}),
        multiSelect: item.multi_select === true,
      }));
      const payload: DeferredUserQuestionPayload = {
        kind: 'moss.user_question.v1',
        askedAt: new Date().toISOString(),
        questions: asks,
      };
      const questionId = ctx.toolCallId?.trim() || `question-${randomUUID()}`;
      suspendToolCall({ continuationId: questionId, payload });
    }

    const stdinIsTTY =
      typeof ctx.stdinIsTTY === 'boolean' ? ctx.stdinIsTTY : Boolean(process.stdin.isTTY);
    // A host-provided asker is the UI the user can see (SDK / IDE). The TTY
    // check applies only when falling back to the process-wide asker.
    const hostAsker = ctx.askUserQuestion;
    const asker = hostAsker ?? getUserQuestionAsker();
    if (!asker || (!hostAsker && !userQuestionIsVisible(stdinIsTTY))) {
      return NON_INTERACTIVE_QUESTION;
    }

    const answers: UserQuestionAnswer[] = [];
    for (let i = 0; i < questions.length; i++) {
      if (ctx.abortSignal?.aborted) return USER_QUESTION_DECLINED_MESSAGE;
      const q = questions[i]!;
      const prompt = formatQuestionPrompt(q, i, questions.length);
      let rawAnswer: string;
      try {
        rawAnswer = await asker(prompt, ctx.abortSignal);
      } catch {
        return USER_QUESTION_DECLINED_MESSAGE;
      }
      if (!rawAnswer || !String(rawAnswer).trim()) return USER_QUESTION_DECLINED_MESSAGE;
      answers.push({
        question: q.question,
        answer: resolveChoice(String(rawAnswer), q.options, Boolean(q.multi_select)),
      });
    }

    return formatUserQuestionAnswerMessage(answers);
  },
};
