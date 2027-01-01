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
