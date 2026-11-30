/** Contract of a slash command: what a handler receives and how it is declared. */

import type { MossAgent } from '@rdk-moss/core';

import type { CliInteractionMode } from '../approval.js';
import type { CliRuntimeStatus } from '../onboarding.js';
import type { SessionUsageSummary, CompactionRecord } from '../session-usage.js';
import type { ContextUsageSnapshot } from '../usage-display.js';

export interface CommandInputOptions {
  label: string;
  initialValue?: string;
  masked?: boolean;
}

export type CommandInputPrompt = (options: CommandInputOptions) => Promise<string | null>;

export type CommandSurface = 'repl' | 'tui';

export interface CommandContext {
  agent: MossAgent;
  runtime: CliRuntimeStatus | undefined;
  sessionKey: string;
  workspace: string;
  locale?: string;
  surface: CommandSurface;

  say(kind: 'system' | 'error', text: string): void;

  prefillInput(text: string): void;

  promptInput?: CommandInputPrompt;

  submitPrompt?(text: string): void;
  getContextUsage?(): ContextUsageSnapshot | undefined;

  /**
   * The todo_write checklist the host is currently showing (TUI panel, REPL
   * tracker). `/todos` needs the live list: reading it back from the session
   * store would miss the turn that is still running.
   */
  getTodos?(): readonly ChecklistItem[] | undefined;
  getSessionUsage?(): SessionUsageSummary | undefined;
  getCompactionHistory?(): readonly CompactionRecord[] | undefined;
  /**
   * The screen as the host currently shows it, one string per line. The TUI
   * supplies it so `/debug` can write what the user saw next to the session.
   * The readline REPL has no screen of its own and omits it.
   */
  getRenderedRows?(): string[];
  /** Optional: keep host interactionMode state in sync with setCliInteractionMode. */
  setInteractionMode?(mode: CliInteractionMode): void;
}

export interface CommandSpec {
  name: `/${string}`;

  aliases?: readonly `/${string}`[];

  /** Where a file command came from; built-ins omit it. */
  scope?: 'workspace' | 'user';

  summary: string;
  /** Raw prompt body for a file-based command. Built-ins omit it. */
  body?: string;
  /**
   * Match only when arguments are present, so the host keeps owning the bare
   * form (`/mcp` has a rich panel in the TUI while `/mcp prompts` works in both
   * surfaces through this registry).
   */
  requiresArgs?: boolean;
  run(ctx: CommandContext, args: string): Promise<void> | void;
}

/** One row of the model's todo_write checklist (status stays a plain string: the
 * tool owns the vocabulary, hosts only display it). */
export interface ChecklistItem {
  content: string;
  status: string;
}
