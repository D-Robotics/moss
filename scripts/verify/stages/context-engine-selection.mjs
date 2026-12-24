import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

export const stage = {
  name: 'context-engine-selection',
  requires: ['build'],
  description: 'Storage selection and the optional task intent protocol are independent',
  async run(context) {
    const { resolveContextEngine, taskIntentRequested } = await import(
      pathToFileURL(path.join(context.root, 'packages/core/dist/session/context-engine.js')).href
    );
    for (const [env, engine, intent] of [
      [{}, 'versioned', false],
      [{ MOSS_CONTEXT_ENGINE: '  VERSIONED  ' }, 'versioned', false],
      [{ MOSS_VERSIONED_CONTEXT: '1' }, 'versioned', false],
      [{ MOSS_CONTEXT_ENGINE: 'legacy', MOSS_VERSIONED_CONTEXT: '1' }, 'legacy', false],
      [{ MOSS_CONTEXT_ENGINE: 'bad', MOSS_VERSIONED_CONTEXT: '0' }, 'legacy', false],
      [{ MOSS_CONTEXT_ENGINE: 'versioned', MOSS_VERSIONED_CONTEXT: '0' }, 'versioned', false],
      [{ MOSS_TASK_INTENT: '1' }, 'versioned', true],
      [{ MOSS_CONTEXT_ENGINE: 'versioned', MOSS_TASK_INTENT: '0' }, 'versioned', false],
      [{ MOSS_CONTEXT_ENGINE: 'legacy', MOSS_TASK_INTENT: '1' }, 'legacy', false],
    ]) {
      assert.equal(taskIntentRequested(env), intent, JSON.stringify(env));
      assert.equal(resolveContextEngine(env), engine, JSON.stringify(env));
    }
    return { ok: true };
  },
};
