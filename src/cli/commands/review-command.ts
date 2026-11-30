/** `/review`, and the messages `/diff` and `/review` share when git is missing or fails. */

import { isZhLocale as isZh } from '../cli-locale.js';
import { chrome } from '../tui/copy.js';
import type { CommandSpec } from './command-types.js';

/** `/diff` or `/review` run outside a git repository. */
export function formatNotGitRepository(
  command: '/diff' | '/review',
  workspace: string,
  zh: boolean = isZh()
): string {
  return command === '/review'
    ? chrome('Not a git repository: {path} — /review needs a git workspace.', zh, {
        path: workspace,
      })
    : chrome('Not a git repository: {path} — /diff needs a git workspace.', zh, {
        path: workspace,
      });
}

/** A real `/diff` run that exited non-zero (TUI and REPL): the first line of git's output. */
export function formatDiffRunFailure(
  exitCode: number | null | undefined,
  output: string,
  zh: boolean = isZh()
): string {
  return chrome('git diff failed (exit {code}): {error}', zh, {
    code: exitCode ?? chrome('signal', zh),
    error: output.trim().split('\n')[0] || chrome('unknown error', zh),
  });
}

/**
 * `/review` runs the same independent-review pipeline the loop uses: the main
 * model calls `review_changes`, which collects the diff and spawns the
 * read-only reviewer with a clean context. The command used to paste a large
 * diff into the main conversation and ask the same model that produced the
 * change to review it — self-review bias plus a diff that ate the window.
 */
function buildReviewPrompt(prNumber?: string): string {
  const target = prNumber ? ` (pr=${prNumber})` : '';
  return [
    `Run an independent review of this change with the review_changes tool${target}.`,
    'Then report the tool result to the user: the verdict, every finding as severity +',
    'file:line + what breaks + fix hint, and anything the reviewer said it could not cover',
    '(for example a truncated diff).',
    'Do not edit files in this turn, do not re-review the code yourself, and do not add',
    'findings the tool did not produce. If it reports nothing to review, say that and stop.',
  ].join(' ');
}

export const reviewCommand: CommandSpec = {
  name: '/review',
  summary:
    'review the working-tree diff (or `/review <PR#>`) for bugs, security, and simplification',
  async run(ctx, args) {
    const zh = isZh(ctx.locale);
    if (!ctx.submitPrompt) {
      ctx.say(
        'error',
        zh
          ? '/review 需要能启动运行的会话；当前环境不可用。'
          : '/review needs a session that can start a run; it is unavailable in this context.'
      );
      return;
    }
    const arg = args.trim();
    const prNumber = arg.replace(/^#/, '');
    if (arg && !/^\d+$/.test(prNumber)) {
      ctx.say(
        'error',
        zh
          ? '用法：/review            （工作区与暂存区改动）\n      /review <拉取请求号>   （用 `gh pr diff` 取 GitHub 拉取请求）'
          : 'Usage: /review            (working tree + staged changes)\n       /review <PR#>     (a GitHub pull request via `gh pr diff`)'
      );
      return;
    }
    ctx.say(
      'system',
      zh
        ? `启动独立 reviewer 评审${prNumber ? ` PR #${prNumber}` : '工作区改动'}（评审者只读，findings 写入 .moss/review.jsonl）…`
        : `Launching an independent reviewer for ${prNumber ? `PR #${prNumber}` : 'the working-tree changes'} (read-only; findings land in .moss/review.jsonl) …`
    );
    ctx.submitPrompt(buildReviewPrompt(prNumber || undefined));
  },
};
