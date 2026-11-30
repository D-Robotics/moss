import path from 'node:path';

/**
 * Where a historical `dist/<area>/...` module is emitted now that the source
 * tree is split into workspace packages. Probes loaded internal modules by
 * their pre-split dist path; this keeps one mapping instead of a special case
 * per probe.
 */
const PACKAGES = [
  { prefix: 'contracts/', target: ['packages', 'contracts', 'dist'] },
  { prefix: 'provider/', target: ['packages', 'ai', 'dist', 'provider'] },
  { prefix: 'core/llm/', target: ['packages', 'ai', 'dist', 'llm'] },
  { prefix: 'device/', target: ['packages', 'device', 'dist'] },
  { prefix: 'context/', target: ['packages', 'context', 'dist'] },
  { prefix: 'core/', target: ['packages', 'core', 'dist'] },
  { prefix: 'tools/', target: ['packages', 'tools', 'dist'] },
  { prefix: 'utils/', target: ['packages', 'foundation', 'dist', 'utils'] },
  { prefix: 'safety/', target: ['packages', 'foundation', 'dist', 'safety'] },
  { exact: 'errors.js', target: ['packages', 'foundation', 'dist'] },
  { exact: 'logger.js', target: ['packages', 'foundation', 'dist'] },
];

/** Absolute path of a dist-relative module, following the package split. */
export function distResolve(root, relative) {
  for (const entry of PACKAGES) {
    if (entry.exact !== undefined) {
      if (relative === entry.exact) return path.join(root, ...entry.target, relative);
      continue;
    }
    if (relative.startsWith(entry.prefix)) {
      return path.join(root, ...entry.target, relative.slice(entry.prefix.length));
    }
  }
  return path.join(root, 'dist', relative);
}
