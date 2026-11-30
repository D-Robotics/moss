#!/usr/bin/env node
/**
 * Load-order probe: every module that sits on a runtime import cycle is the
 * first module a fresh process loads.
 *
 * A cycle is harmless until the evaluation order changes. When the module
 * entered first is one whose `const` another member's load-time code reads,
 * the result is "Cannot access 'X' before initialization". The structure
 * budget counts the cycles; this probe shows that none of them bites today,
 * whichever member a host happens to import first.
 */
import path from 'node:path';
import { captureProcess } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const startedAt = Date.now();

async function run(args, env = process.env) {
  return captureProcess(process.execPath, args, {
    cwd: root,
    env: { ...env, MOSS_NO_RDK_DOCS: '1' },
    timeoutMs: 60_000,
  });
}

const metrics = await run([path.join(root, 'scripts/structure-metrics.mjs'), '--json']);
// A budget overrun is the structure stage's finding, not this probe's; only an
// unreadable report is a failure here.
let cycles;
try {
  cycles = JSON.parse(metrics.stdout.slice(metrics.stdout.indexOf('{'))).report.importCycles;
} catch {
  console.error(
    `[load-order] could not read the structure report:\n${metrics.stderr || metrics.stdout}`
  );
  process.exit(1);
}
const members = [...new Set(cycles.flatMap((cycle) => cycle.split(' -> ')))].sort();
// src/cli/x.ts -> dist/cli/x.js ; packages/<p>/src/x.ts -> packages/<p>/dist/x.js
const distOf = (rel) => {
  const m = rel.match(/^packages\/([^/]+)\/src\/(.*)\.tsx?$/);
  if (m) return path.join(root, 'packages', m[1], 'dist', `${m[2]}.js`);
  return path.join(root, 'dist', `${rel.replace(/^src\//, '').replace(/\.tsx?$/, '')}.js`);
};

const results = await Promise.all(
  members.map(async (member) => {
    const file = distOf(member);
    const url = path.isAbsolute(file) ? (await import('node:url')).pathToFileURL(file).href : file;
    const script = `await import(${JSON.stringify(url)});`;
    const result = await run(['--input-type=module', '-e', script]);
    const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
    const reason =
      text.split('\n').find((line) => /\b\w*Error\b/.test(line)) ??
      text.trim().split('\n').at(-1) ??
      '';
    return { member, ok: result.status === 0, detail: reason.trim() };
  })
);

let failed = 0;
for (const r of results) {
  if (r.ok) continue;
  failed += 1;
  console.log(`[load-order] FAIL ${r.member} loaded first: ${r.detail.slice(0, 300)}`);
}
console.log(
  `[load-order] ${results.length - failed}/${results.length} cycle members load first without a TDZ error, over ${cycles.length} cycle(s), in ${Date.now() - startedAt}ms`
);
if (failed > 0) process.exit(1);
