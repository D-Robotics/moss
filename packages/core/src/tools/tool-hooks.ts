import type { Tool, ToolContext } from './tool-types.js';
import { abortable, combineAbortSignals } from '@rdk-moss/foundation/utils/abort-signals.js';
import { ErrorCode, MossError, isMossError } from '@rdk-moss/foundation/errors.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';

export type PreToolUseDecision =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'modify'; input: Record<string, unknown>; reason?: string };

export interface PreToolUseHook {
  name: string;
  priority: number;
  check(params: {
    tool: Tool;
    input: Record<string, unknown>;
    ctx: ToolContext;
    sessionId: string;
  }): Promise<PreToolUseDecision | null>;
}

export type PreToolHookContext = {
  toolName: string;
  input: Record<string, unknown>;
  sessionKey: string;
};

export type PreToolHookResult =
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; message: string };

export type PreToolHook = (ctx: PreToolHookContext) => Promise<PreToolHookResult>;

const preToolHooks: PreToolHook[] = [];

export function registerPreToolHook(hook: PreToolHook): () => void {
  preToolHooks.push(hook);
  return () => {
    const i = preToolHooks.indexOf(hook);
    if (i !== -1) preToolHooks.splice(i, 1);
  };
}

export async function runPreToolHookChain(
  toolName: string,
  input: Record<string, unknown>,
  sessionKey: string
): Promise<PreToolHookResult> {
  let current: Record<string, unknown> = { ...input };
  for (const hook of preToolHooks) {
    const r = await hook({ toolName, input: current, sessionKey });
    if (!r.ok) return r;
    current = { ...r.input };
  }
  return { ok: true, input: current };
}

export interface PostToolUseHook {
  name: string;
  priority: number;
  process(params: {
    tool: Tool;
    input: Record<string, unknown>;
    result: string;
    isError: boolean;
    durationMs: number;
    ctx: ToolContext;
    sessionId: string;
  }): Promise<{ result: string } | null>;
}

export interface PostToolUseFailureHook {
  name: string;
  priority: number;
  process(params: {
    tool: Tool;
    input: Record<string, unknown>;
    result: string;
    durationMs: number;
    ctx: ToolContext;
    sessionId: string;
  }): Promise<{ result: string } | null>;
}

export class ToolHookRegistry {
  private preHooks: PreToolUseHook[] = [];
  private postHooks: PostToolUseHook[] = [];
  private postFailureHooks: PostToolUseFailureHook[] = [];

  registerPre(hook: PreToolUseHook): void {
    this.preHooks.push(hook);
    this.preHooks.sort((a, b) => a.priority - b.priority);
  }

  registerPost(hook: PostToolUseHook): void {
    this.postHooks.push(hook);
    this.postHooks.sort((a, b) => a.priority - b.priority);
  }

  registerPostFailure(hook: PostToolUseFailureHook): void {
    this.postFailureHooks.push(hook);
    this.postFailureHooks.sort((a, b) => a.priority - b.priority);
  }

  unregisterPre(name: string): boolean {
    const idx = this.preHooks.findIndex((h) => h.name === name);
    if (idx === -1) return false;
    this.preHooks.splice(idx, 1);
    return true;
  }

  unregisterPost(name: string): boolean {
    const idx = this.postHooks.findIndex((h) => h.name === name);
    if (idx === -1) return false;
    this.postHooks.splice(idx, 1);
    return true;
  }

  unregisterPostFailure(name: string): boolean {
    const idx = this.postFailureHooks.findIndex((h) => h.name === name);
    if (idx === -1) return false;
    this.postFailureHooks.splice(idx, 1);
    return true;
  }

  async runPreHooks(params: {
    tool: Tool;
    input: Record<string, unknown>;
    ctx: ToolContext;
    sessionId: string;
  }): Promise<{ decision: PreToolUseDecision; hookName?: string }> {
    let currentInput = params.input;
    let lastModifyingHookName: string | undefined;

    for (const hook of this.preHooks) {
      try {
        const decision = await abortable(
          hook.check({ ...params, input: currentInput }),
          params.ctx.abortSignal
        );
        if (!decision) continue;
        if (decision.action === 'block') return { decision, hookName: hook.name };
        if (decision.action === 'modify') {
          currentInput = decision.input;
          lastModifyingHookName = hook.name;
        }
      } catch (err) {
        if (isMossError(err) && err.code === ErrorCode.USER_ABORTED) throw err;
        getRootLogger()
          .child('tool-hooks')
          .warn(
            `PreToolUse hook "${hook.name}" error: ${err instanceof Error ? err.message : err}`
          );
      }
    }

    return lastModifyingHookName
      ? {
          decision: { action: 'modify', input: currentInput },
          hookName: lastModifyingHookName,
        }
      : { decision: { action: 'allow' } };
  }

  async runPostHooks(params: {
    tool: Tool;
    input: Record<string, unknown>;
    result: string;
    isError: boolean;
    durationMs: number;
    ctx: ToolContext;
    sessionId: string;
    onModified?: () => void;
  }): Promise<string> {
    let currentResult = params.result;
    for (const hook of this.postHooks) {
      try {
        const modification = await abortable(
          hook.process({ ...params, result: currentResult }),
          params.ctx.abortSignal
        );
        if (modification) {
          params.onModified?.();
          currentResult = modification.result;
        }
      } catch (err) {
        if (isMossError(err) && err.code === ErrorCode.USER_ABORTED) throw err;
        getRootLogger()
          .child('tool-hooks')
          .warn(
            `PostToolUse hook "${hook.name}" error: ${err instanceof Error ? err.message : err}`
          );
      }
    }
    return currentResult;
  }

  async runPostFailureHooks(params: {
    tool: Tool;
    input: Record<string, unknown>;
    result: string;
    durationMs: number;
    ctx: ToolContext;
    sessionId: string;
    onModified?: () => void;
  }): Promise<string> {
    let currentResult = params.result;
    for (const hook of this.postFailureHooks) {
      try {
        const modification = await abortable(
          hook.process({ ...params, result: currentResult }),
          params.ctx.abortSignal
        );
        if (modification) {
          params.onModified?.();
          currentResult = modification.result;
        }
      } catch (err) {
        if (isMossError(err) && err.code === ErrorCode.USER_ABORTED) throw err;
        getRootLogger()
          .child('tool-hooks')
          .warn(
            `PostToolUseFailure hook "${hook.name}" error: ${err instanceof Error ? err.message : err}`
          );
      }
    }
    return currentResult;
  }
}

export function createSecretSanitizerHook(sanitize: (text: string) => string): PostToolUseHook {
  return {
    name: 'secret-sanitizer',
    priority: 10,
    async process({ result }) {
      const sanitized = sanitize(result);
      return sanitized !== result ? { result: sanitized } : null;
    },
  };
}

export function createTimingHook(
  onTiming: (toolName: string, durationMs: number, isError: boolean) => void
): PostToolUseHook {
  return {
    name: 'timing',
    priority: 100,
    async process({ tool, durationMs, isError }) {
      onTiming(tool.name, durationMs, isError);
      return null;
    },
  };
}

export function createReadOnlyHook(isWriteTool: (toolName: string) => boolean): PreToolUseHook {
  return {
    name: 'read-only',
    priority: 1,
    async check({ tool }) {
      if (isWriteTool(tool.name)) {
        return { action: 'block', reason: 'Read-only mode — write operations are not allowed' };
      }
      return null;
    },
  };
}

export function createExecLikeFailureHintHook(
  isExecLike: (toolName: string) => boolean = (name) => name === 'exec' || name === 'device_exec'
): PostToolUseFailureHook {
  const hint =
    '\n\n[Recovery hint] Verify: correct environment (local vs SSH device), working directory, absolute paths, permissions, dependencies, and network; try simplifying to a single command.';
  return {
    name: 'exec-like-failure-hint',
    priority: 50,
    async process({ tool, result }) {
      if (!isExecLike(tool.name)) return null;
      if (result.includes('[Recovery hint]')) return null;
      return { result: result + hint };
    },
  };
}

export function wrapToolWithAbortSignal<T>(tool: Tool<T>, runSignal: AbortSignal): Tool<T> {
  const original = tool.execute;
  return {
    ...tool,
    async execute(input: T, ctx: ToolContext): Promise<string> {
      const combined = combineAbortSignals(ctx.abortSignal, runSignal);
      if (combined?.aborted) {
        throw new MossError({ code: ErrorCode.USER_ABORTED, message: 'Operation aborted' });
      }
      return original(input, { ...ctx, abortSignal: combined });
    },
  };
}
