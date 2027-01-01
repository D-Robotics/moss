import { ErrorCode, isMossError } from '@rdk-moss/foundation/errors.js';
import { assertShellWritesWithinRoots } from '@rdk-moss/foundation/safety/shell-write-sandbox.js';
import type { ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import { extractShellMutationPaths } from '@rdk-moss/context/stale-read-invalidate.js';
import {
  includeProtectedPathsInMutationSnap,
  snapshotMutationFiles,
} from '@rdk-moss/foundation/safety/redacted-writeback.js';
import {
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
    return { paths, mutationSnap, protectedSnapBefore };
  } catch (error) {
    disposeProtectedPathSnapshot(protectedSnapBefore);
    throw error;
  }
}
