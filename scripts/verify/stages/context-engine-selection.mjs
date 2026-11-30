/**
 * Which context engine a run picks, and in what order the switches win.
 *
 * The choice used to be a side effect of the session-store constructor, so
 * `MOSS_CONTEXT_ENGINE` did not exist and an explicit override could not move a
 * workspace off an engine it had already used. This drives the built resolver
 * through the precedence table, including the garbage-value case that must be
 * ignored rather than silently selecting an engine.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const stage = {
  name: 'context-engine-selection',
  requires: ['build'],
  description:
    'the context engine follows an explicit switch, then the legacy flag, then an existing store',
  async run(context) {
    try {
      const { resolveContextEngine } = await import(
        pathToFileURL(path.join(context.root, 'dist/core/session/context-engine.js')).href
      );
      const cases = [
        [{}, false, 'legacy'],
        [{}, true, 'versioned'],
        [{ MOSS_VERSIONED_CONTEXT: '1' }, false, 'versioned'],
        [{ MOSS_VERSIONED_CONTEXT: '0' }, true, 'legacy'],
        [{ MOSS_CONTEXT_ENGINE: 'legacy' }, true, 'legacy'],
        [{ MOSS_CONTEXT_ENGINE: 'versioned' }, false, 'versioned'],
        [{ MOSS_CONTEXT_ENGINE: 'legacy', MOSS_VERSIONED_CONTEXT: '1' }, false, 'legacy'],
        [{ MOSS_CONTEXT_ENGINE: 'nonsense' }, true, 'versioned'],
        [{ MOSS_CONTEXT_ENGINE: '  VERSIONED  ' }, false, 'versioned'],
      ];
      const failures = [];
      for (const [env, exists, expected] of cases) {
        const actual = resolveContextEngine({ env, versionedStoreExists: exists });
        if (actual !== expected) {
          failures.push(
            `${JSON.stringify(env)} + store=${String(exists)} → ${actual}, expected ${expected}`
          );
        }
      }
      if (failures.length > 0) return { ok: false, detail: failures.join('; ') };
      console.log(`[context-engine-selection] ${cases.length} precedence cases agree`);
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  },
};
