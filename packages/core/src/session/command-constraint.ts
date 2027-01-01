import type {
  TaskIntentInput,
  TaskIntentSnapshot,
  TurnDecision,
} from '@rdk-moss/contracts/task-intent.js';
import { pairToolResults, rejectedBeforeDispatch } from '../task/conclusion.js';
import type { ToolCall, ToolResult } from '../tools/tool-types.js';

const prefix = 'command_once:';

/** A host may offer this declaration only where it enforces the corresponding tool policy. */
export const COMMAND_CONSTRAINT_GUIDANCE =
  'When the user explicitly limits execution to one literal foreground command, add a constraints change in turn_decision. ' +
  'Quote the instruction including the entire command. Use value command_once: followed by a JSON object with tool (exec or device_exec), command (exact text), and only requested options: timeoutMs (integer), filesOnly (true for local file tools only besides exec), output (verbatim or ordered for device_exec). ' +
  'A step in a larger task is not a run-wide limit. This declaration never grants permission.';

export interface CommandConstraint {
  tool: 'exec' | 'device_exec';
  command: string;
  timeoutMs?: number;
  filesOnly?: true;
  output?: 'verbatim' | 'ordered';
}

type Declaration = { messageId: string; quote: string; value: string; rule: CommandConstraint };
type Reservation = { runId: string; sessionKey: string; toolCallId: string; turn?: number };
type BoundCommand = Readonly<CommandConstraint & { revision: number }>;

function decode(value: string, quote: string): CommandConstraint {
  const spec: unknown = JSON.parse(value.slice(prefix.length));
  if (!spec || typeof spec !== 'object' || Array.isArray(spec))
    throw new Error('Expected a command constraint object.');
  const { tool, command, timeoutMs, filesOnly, output, ...extra } = spec as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    (tool !== 'exec' && tool !== 'device_exec') ||
    typeof command !== 'string' ||
    !command.trim() ||
    command !== command.trim() ||
    !quote.includes(command) ||
    (timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) ||
    (filesOnly !== undefined && (filesOnly !== true || tool !== 'exec')) ||
    (output !== undefined &&
      (tool !== 'device_exec' || (output !== 'verbatim' && output !== 'ordered')))
  )
    throw new Error(
      'Invalid command constraint. Cite the exact command and use only supported options.'
    );
  return { tool, command, timeoutMs, filesOnly, output };
}

/** Per run. The user input and committed snapshot come from the host, never from tool arguments. */
export function createCommandConstraint(
  input: TaskIntentInput,
  getIntent: () => TaskIntentSnapshot | undefined,
  supported: (rule: Readonly<CommandConstraint>) => boolean
) {
  let reserved: { rule: BoundCommand; scope?: Reservation } | undefined;
  let lastRelease = -1;

  let active: Declaration | undefined;
  let proposed: (Declaration & { inputSeq: number }) | undefined;
  let offered: BoundCommand | null | undefined;

  function read(author: TaskIntentInput, value: string, quote: string): Declaration {
    if (!quote || !author.text.includes(quote))
      throw new Error('Quote the current user instruction.');
    const rule = decode(value, quote);
    if (!supported(rule))
      throw new Error('The command constraint does not fit this execution target.');
    return { messageId: author.id, quote, value, rule };
  }

  function validateDecision(
    decision: Readonly<TurnDecision>,
    inputs: readonly TaskIntentInput[] = [input]
  ) {
    offered = undefined;
    proposed = undefined;
    const additions = decision.changes.filter(
      (change) =>
        change.field === 'constraints' &&
        change.operation === 'add' &&
        change.value.startsWith(prefix)
    );
    if (!additions.length) return;
    const [change] = additions;
    const author = inputs.find((entry) => entry.id === change.messageId);
    if (
      additions.length !== 1 ||
      !author ||
      !decision.messageIds.includes(change.messageId) ||
      decision.disposition !== 'execute'
    )
      throw new Error('A single command constraint must cite the current execution request.');
    proposed = { ...read(author, change.value, change.quote), inputSeq: decision.inputSeq };
  }

  function committed(): BoundCommand | undefined {
    const intent = getIntent();
    if (
      !intent ||
      intent.pending ||
      intent.disposition !== 'execute' ||
      intent.processedSeq !== intent.inputSeq
    )
      return reserved?.rule;
    const { constraints, constraintSources } = intent.state;
    const matches = ({ value, messageId, quote }: Declaration) => {
      const source = constraintSources?.[value];
      return (
        source?.messageId === messageId && source.quote === quote && constraints.includes(value)
      );
    };
    // A vetoed or superseded decision must never release a spent command.
    if (proposed && proposed.inputSeq === intent.inputSeq && matches(proposed)) {
      if (active?.messageId !== proposed.messageId) reserved = undefined;
      active = proposed;
      proposed = undefined;
    }
    if (reserved) return reserved.rule;
    // Resuming a previously committed input does not invoke the decision hook again.
    if (!active) {
      const value = constraints.find(
        (v) => v.startsWith(prefix) && constraintSources?.[v]?.messageId === input.id
      );
      const source = value && constraintSources?.[value];
      if (value && source) active = read(input, value, source.quote);
    }
    if (!active || !matches(active)) return;
    return Object.freeze({ ...active.rule, revision: intent.revision });
  }

  function current() {
    const rule = committed();
    offered = rule ?? null;
    return rule;
  }

  return {
    validateDecision,
    current,
    // Listing tools is advisory. Dispatch and final readback always recheck the live snapshot.
    offered: () => (proposed || offered === undefined ? current() : (offered ?? undefined)),
    get claimed() {
      return !!reserved;
    },
    reserve(name: string, input: unknown, scope?: Reservation) {
      const rule = current();
      if (!rule) return true;
      if (reserved || name !== rule.tool || !input || typeof input !== 'object') return false;
      const args = input as Record<string, unknown>;
      if (
        args.command !== rule.command ||
        args.run_in_background ||
        args.runInBackground ||
        args.background ||
        args.runDetached ||
        args.wait === false
      )
        return false;
      if (
        rule.timeoutMs !== undefined &&
        ((args.timeout_ms ?? args.timeoutMs) !== rule.timeoutMs ||
          (args.timeoutMs !== undefined && args.timeoutMs !== rule.timeoutMs))
      )
        return false;
      reserved = {
        rule,
        scope: scope && {
          runId: scope.runId,
          sessionKey: scope.sessionKey,
          toolCallId: scope.toolCallId,
          turn: scope.turn,
        },
      };
      return true;
    },
    settle(call: ToolCall, result: ToolResult) {
      const scope = reserved?.scope;
      if (
        !reserved ||
        !scope ||
        call.id !== scope.toolCallId ||
        call.name !== reserved.rule.tool ||
        call.input.command !== reserved.rule.command ||
        (scope.turn !== undefined && call.turn !== scope.turn)
      )
        return;
      const [row] = pairToolResults([call], [result], scope);
      const receipt = row.result?.receipt;
      if (
        !receipt ||
        receipt.taskRevision !== reserved.rule.revision ||
        receipt.turn <= lastRelease
      )
        return;
      // Refusal, cancellation, an attempted command and uncertain effects all close this budget.
      if (rejectedBeforeDispatch(result, receipt)) {
        lastRelease = receipt.turn;
        reserved = undefined;
      } else {
        reserved.scope = undefined;
      }
    },
  };
}
