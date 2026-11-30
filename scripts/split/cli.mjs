#!/usr/bin/env node
/**
 * Split a TypeScript module by top-level declaration, and point every caller
 * at the file each declaration moved to.
 *
 *   node scripts/split/cli.mjs <source.ts> <plan.json>
 *
 * plan.json names target files next to the source and the declarations that go
 * into each. A statement that declares nothing is addressed by its line:
 *
 *   { "config-types.ts": { "header": "One line on what the file is.",
 *                          "decls": ["ConfigFile", "@2995"] } }
 *
 * Steps, each a script under scripts/split that can also run alone:
 *   plan-map         where every name will live
 *   split-module     write the targets and the slimmed source; rewrite the
 *                    static named imports of every first-party caller; refuse
 *                    a cycle between the new files
 *   rewrite-dynamic  point `await import('x')` destructurings and inline
 *                    `import('x').T` types at the new files
 *   repair-imports   let the compiler finish the imports: drop what a file no
 *                    longer reads, add what it lost, make type-only imports
 *
 * What it does not do: it does not read a scope. A local binding that shadows
 * an imported name looks like a use of the import, and only the compiler
 * disagrees. That is why repair-imports exists, and why the result must be
 * formatted, type-checked and gated before it is committed. A split can also
 * move a module's load-time code onto an import cycle it was not on before;
 * the `structure` stage counts cycles and the `load-order` stage loads every
 * cycle member first in a fresh process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { captureProcess, runProcess } from '../verify/lib/proc.mjs';

const repo = path.resolve(import.meta.dirname, '../..');
const here = (name) => path.join(import.meta.dirname, name);
const [sourceRel, planFile] = process.argv.slice(2);
if (!sourceRel || !planFile) {
  console.error('usage: node scripts/split/cli.mjs <source.ts> <plan.json>');
  process.exit(2);
}
const planPath = path.resolve(repo, planFile);
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
const targets = Object.keys(plan).map((target) =>
  path.join(path.dirname(sourceRel), target).split(path.sep).join('/')
);

async function step(name, args, capture = false) {
  const runner = capture ? captureProcess : runProcess;
  const result = await runner(process.execPath, [here(name), ...args], {
    cwd: repo,
    ...(capture ? {} : { stdio: 'inherit' }),
  });
  if (result.status !== 0) {
    console.error(`[split] ${name} exited ${result.status ?? result.signal}`);
    if (capture) console.error(result.stderr);
    process.exit(result.status ?? 1);
  }
  return result.stdout;
}

const mapText = await step('plan-map.mjs', [sourceRel, planPath], true);
const map = JSON.parse(mapText);
const stay = `./${path.basename(sourceRel).replace(/\.tsx?$/, '.js')}`;
const moved = Object.fromEntries(
  Object.entries(map).filter(
    ([, spec]) => spec.replace(/^type:/, '').startsWith('./') && spec.replace(/^type:/, '') !== stay
  )
);
const cacheDir = path.join(repo, '.cache');
fs.mkdirSync(cacheDir, { recursive: true });
const mapFile = path.join(cacheDir, `split-map-${path.basename(sourceRel)}.json`);
const movedFile = path.join(cacheDir, `split-moved-${path.basename(sourceRel)}.json`);
fs.writeFileSync(mapFile, mapText);
fs.writeFileSync(movedFile, JSON.stringify(moved));

await step('split-module.mjs', [sourceRel, planPath]);
await step('rewrite-dynamic.mjs', [sourceRel, movedFile]);
await step('repair-imports.mjs', [
  mapFile,
  sourceRel,
  ...targets.filter((target) => fs.existsSync(path.join(repo, target))),
]);
console.log('[split] next: format the touched files, run the types, then the gate');
