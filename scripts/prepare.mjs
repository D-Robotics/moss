#!/usr/bin/env node
/**
 * `prepare` lifecycle script: gate the Node version, then build.
 *
 * npm runs it on a local `npm install` and before `npm pack` / `npm publish`.
 * npm 10 runs it even under `--ignore-scripts`, so a dry-run pack from the
 * publish-contract probe would rebuild the whole tree in the middle of the
 * verify gate. That probe sets MOSS_SKIP_PREPARE=1. Nothing else should.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function run(script, args = []) {
  const result = spawnSync(process.execPath, [path.join(root, script), ...args], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[prepare] ${script} failed to start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run('scripts/check-node-version.cjs');
if (process.env.MOSS_SKIP_PREPARE === '1') process.exit(0);
run('scripts/verify/cli.mjs', ['--stage', 'build', '--clean']);
