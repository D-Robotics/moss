import { ErrorCode, isMossError } from '@rdk-moss/foundation/errors.js';
import { assertShellWritesWithinRoots } from '@rdk-moss/foundation/safety/shell-write-sandbox.js';
import fs from 'node:fs';
import path from 'node:path';
import { isProtectedPathApproved } from '@rdk-moss/foundation/safety/protected-path-approvals.js';
import type { ProtectedPathChangeReport, ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import { extractShellMutationPaths } from '@rdk-moss/context/stale-read-invalidate.js';
import {
  filesWithIncreasedPlaceholderCount,
  formatRedactedWritebackWarning,
  includeProtectedPathsInMutationSnap,
  snapshotMutationFiles,
} from '@rdk-moss/foundation/safety/redacted-writeback.js';
import {
  diffProtectedPathSnapshots,
  filterExpectedGitMetadataChanges,
  formatProtectedPathModifiedNotice,
  takeProtectedPathSnapshotAfter,
  restoreProtectedPathChanges,
  PROTECTED_PATHS_UNVERIFIED,
  type ProtectedPathChange,
  disposeProtectedPathSnapshot,
  takeProtectedPathSnapshot,
} from '@rdk-moss/foundation/safety/protected-path-snapshot.js';

export async function checkShellRoots(ctx: ToolContext, command: string) {
  if (!ctx.execWriteRoots?.length) return;
  try {
    await assertShellWritesWithinRoots(command, {
      cwd: ctx.workspaceDir,
      roots: ctx.execWriteRoots,
    });
  } catch (error) {
    // Preserve typed preflight refusals in the loop. Direct string-tool callers
    // have no dispatch boundary and retain their existing error channel.
    if (ctx.beginToolDispatch && isMossError(error) && error.code === ErrorCode.TOOL_NOT_ALLOWED)
      throw error;
    return (
      'Command blocked: shell write escapes the workspace sandbox (' +
      (error instanceof Error ? error.message : String(error)) +
      '). Write to a path inside the workspace.'
    );
  }
}

/** After all async checks, take a single snapshot immediately before dispatch.
 * Background jobs keep it until exit, even if the tool already returned a handle. */
export function beginShellDispatch(ctx: ToolContext, command: string) {
  ctx.abortSignal?.throwIfAborted();
  const root = ctx.workspaceDir || process.cwd();
  const paths = extractShellMutationPaths(command);
  const mutationSnap = snapshotMutationFiles(root, paths);
  const protectedSnapBefore = takeProtectedPathSnapshot(root, {
    home: process.env.HOME,
    configPaths: ctx.protectedConfigPaths,
  });
  try {
    includeProtectedPathsInMutationSnap(
      mutationSnap,
      [...protectedSnapBefore.display.keys()].filter(
        (p) => !protectedSnapBefore.configOnlyPaths?.has(p)
      )
    );
    ctx.beginToolDispatch?.();
    let report: ReturnType<typeof finishShell> | undefined;
    return {
      paths,
      finish: () => (report ??= finishShell(command, protectedSnapBefore, mutationSnap)),
      abandon: () => disposeProtectedPathSnapshot(protectedSnapBefore),
    };
  } catch (error) {
    disposeProtectedPathSnapshot(protectedSnapBefore);
    throw error;
  }
}

/** Capture placeholder growth before restoring files. Report the actual state
 * after restoration, and retain structured observations even if output is clipped. */
function finishShell(
  command: string,
  before: ReturnType<typeof takeProtectedPathSnapshot>,
  mutations: Map<string, Buffer | null>
) {
  const zh = /^zh\b/i.test(process.env.MOSS_LOCALE || process.env.LANG || '');
  let notice = '',
    writebackWarning = '';
  let changes: ProtectedPathChangeReport[] = [];
  try {
    const hits = filesWithIncreasedPlaceholderCount(mutations);
    const diff = filterExpectedGitMetadataChanges(
      command,
      diffProtectedPathSnapshots(
        before,
        takeProtectedPathSnapshotAfter(before, { home: process.env.HOME })
      )
    );
    if (diff.length) {
      const paths = new Map<string, string>();
      for (const [abs, label] of before.display) if (!paths.has(label)) paths.set(label, abs);
      const tracked = diff.filter(
        (c) => !isProtectedPathApproved(paths.get(c.path) ?? path.resolve(before.cwd, c.path))
      );
      if (tracked.length) {
        const restores = restoreProtectedPathChanges(before, tracked);
        const outcomes = new Map(restores.map((r) => [r.path, r.outcome]));
        changes = tracked.map((c) => ({
          path: c.path,
          kind: c.kind,
          ...(c.keys && { keys: [...c.keys] }),
          ...(c.reason && { reason: c.reason }),
          ...(outcomes.has(c.path) && { restoreOutcome: outcomes.get(c.path) }),
        }));
        notice = formatProtectedPathModifiedNotice(tracked, zh, command, restores);
      }
    }
    const kept: string[] = [],
      restored: string[] = [];
    for (const file of hits) {
      try {
        if (mutations.get(file)?.equals(fs.readFileSync(file))) {
          restored.push(file);
          continue;
        }
      } catch {
        /* Missing files cannot confirm restoration. */
      }
      kept.push(file);
    }
    writebackWarning = formatRedactedWritebackWarning(kept, restored);
  } catch {
    const unknown: ProtectedPathChange = {
      path: PROTECTED_PATHS_UNVERIFIED,
      kind: 'modified',
      reason: 'unreadable',
    };
    changes.push(unknown);
    try {
      notice = formatProtectedPathModifiedNotice([unknown], zh, command, []);
    } catch {
      /* The receipt is authoritative. */
    }
  } finally {
    disposeProtectedPathSnapshot(before);
  }
  return { changes, notice, writebackWarning };
}
