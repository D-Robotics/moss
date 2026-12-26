import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

const storage = new AsyncLocalStorage<{ workspace: string; root: string }>();

/** Logical workspace stays unchanged for tool execution and input versioning. */
export function withTaskStorage<T>(workspaceDir: string, storageDir: string, action: () => T): T {
  return storage.run(
    { workspace: path.resolve(workspaceDir), root: path.resolve(storageDir) },
    action
  );
}

export function taskStorageRoot(workspaceDir: string): string {
  const scope = storage.getStore();
  return scope && path.resolve(workspaceDir) === scope.workspace ? scope.root : workspaceDir;
}

export function taskStoragePath(workspaceDir: string, ...parts: string[]): string {
  return path.join(taskStorageRoot(workspaceDir), '.moss', ...parts);
}
