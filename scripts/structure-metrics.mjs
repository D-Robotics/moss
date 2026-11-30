#!/usr/bin/env node
/**
 * Structural metrics for the source tree, plus a ratchet budget.
 *
 * This is the measurement lever for the architecture cleanup: every cleanup
 * commit lowers a budget number, and any plain feature commit that worsens one
 * fails the `structure` verify stage. It reports only facts the source tree
 * proves: physical lines, file sizes, import reachability from the two entry
 * points, how many distinct layers the core loop reaches into, and how many
 * compatibility shims remain.
 *
 *   node scripts/structure-metrics.mjs            # human summary + budget check
 *   node scripts/structure-metrics.mjs --json     # machine-readable report
 *   node scripts/structure-metrics.mjs --update   # rewrite the budget from the tree
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const srcRoot = path.join(root, 'src');
const budgetPath = path.join(root, 'scripts', 'structure-budget.json');
const require = createRequire(import.meta.url);
const ts = require('typescript');

const args = new Set(process.argv.slice(2));
const asJson = args.has('--json');
const update = args.has('--update');

const ENTRIES = ['src/index.ts', 'src/cli.ts', 'src/cli-main.ts'];
/** Shims are re-export-only files; they are allowed but counted. */
const SHIM_MAX_BODY_LINES = 6;
/** Files larger than this are reported one by one. */
const LARGE_FILE_LINES = 800;
/**
 * Dev tooling that lives in src for the build but is loaded by a script, not by
 * the CLI or the SDK. Listed here so it is not reported as dead product code.
 */
const TOOLING_MODULES = new Set(['src/cli/context-report.ts']);
/** Public entry files the root package exposes through its exports map. */
const ENTRY_MODULES = new Set(['src/rsi-managed-package.ts', 'src/rsi-shared.ts']);
/** Layers that the core loop must not reach into once decoupling lands. */
const LOOP_FORBIDDEN_TARGETS = new Set();

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
      continue;
    }
    if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function toRel(file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function countLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/**
 * Code lines: blank lines removed and import/export-from statements collapsed.
 * The loop coupling budget measures logic, not import text, so a package split
 * that lengthens a specifier does not read as a coupling regression.
 */
function countLogicLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  let count = 0;
  let inImport = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (inImport) {
      if (/\}\s*from\b|^from\b|^['"]/.test(trimmed)) inImport = false;
      continue;
    }
    if (trimmed.length === 0) continue;
    if (/^(import|export)\b[^;]*\bfrom\b/.test(trimmed) || /^import\s+['"]/.test(trimmed)) {
      if (!/;\s*$/.test(trimmed) && /\{[^}]*$/.test(trimmed)) inImport = true;
      continue;
    }
    if (/^import\s+type\b/.test(trimmed)) {
      if (!/;\s*$/.test(trimmed) && /\{[^}]*$/.test(trimmed)) inImport = true;
      continue;
    }
    count += 1;
  }
  return count;
}

function bodyLineCount(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith('*') && !trimmed.startsWith('//');
  }).length;
}

function resolveSpecifier(fromFile, specifier) {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  if (/\.(js|ts|tsx)$/.test(base)) {
    candidates.push(base.replace(/\.(js|tsx)$/, '.ts'), base.replace(/\.js$/, '.tsx'));
  }
  candidates.push(`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function importedSpecifiers(file) {
  const text = fs.readFileSync(file, 'utf8');
  const info = ts.preProcessFile(text, true, true);
  const specifiers = new Set();
  for (const entry of [
    ...info.importedFiles,
    ...info.referencedFiles,
    ...info.typeReferenceDirectives,
  ]) {
    if (entry.fileName) specifiers.add(entry.fileName);
  }
  // preProcessFile reports dynamic imports in importedFiles when readImportFiles=true.
  for (const match of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.add(match[1]);
  }
  return [...specifiers];
}

const files = walk(srcRoot);
const coreRoot = path.join(root, 'packages/core/src');
const coreFiles = fs.existsSync(coreRoot) ? walk(coreRoot) : [];
const analysisFiles = [...files, ...coreFiles];
const fileSet = new Set(analysisFiles);
const edges = new Map();
const packageDeps = new Map();
const importEdges = [];
for (const file of analysisFiles) {
  const resolved = [];
  const external = new Set();
  for (const specifier of importedSpecifiers(file)) {
    if (specifier.startsWith('@rdk-moss/')) {
      external.add(specifier.split('/').slice(0, 2).join('/'));
      continue;
    }
    const target = resolveSpecifier(file, specifier);
    if (!target || !fileSet.has(target)) continue;
    resolved.push(target);
    importEdges.push({ from: toRel(file), to: toRel(target) });
  }
  edges.set(file, resolved);
  packageDeps.set(file, external);
}

// Reachability from the package-root SDK and the CLI entry.
const reached = new Set();
const queue = [];
for (const entry of ENTRIES) {
  const full = path.resolve(root, entry);
  if (fileSet.has(full)) {
    reached.add(full);
    queue.push(full);
  }
}
while (queue.length > 0) {
  const current = queue.pop();
  for (const next of edges.get(current) ?? []) {
    if (reached.has(next)) continue;
    reached.add(next);
    queue.push(next);
  }
}
const deadModules = files
  .filter((file) => !reached.has(file))
  .map(toRel)
  .filter((rel) => !TOOLING_MODULES.has(rel) && !ENTRY_MODULES.has(rel))
  .sort();

const sizes = files.map((file) => ({ path: toRel(file), lines: countLines(file) }));
sizes.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
const totalLines = sizes.reduce((sum, file) => sum + file.lines, 0);
const filesOverLarge = sizes.filter((file) => file.lines > LARGE_FILE_LINES);

const shimFiles = files
  .filter((file) => {
    const text = fs.readFileSync(file, 'utf8');
    if (!/^\s*export\s+\*\s+from/m.test(text)) return false;
    return bodyLineCount(file) <= SHIM_MAX_BODY_LINES;
  })
  .map(toRel)
  .filter((rel) => !ENTRY_MODULES.has(rel))
  .sort();

// Coupling: distinct top-level src areas imported by the core loop.
const loopDir = path.join(root, 'packages/core/src/loop');
const loopFiles = fs.existsSync(loopDir)
  ? walk(loopDir).filter((file) => file.endsWith('.ts'))
  : [];
const loopTargets = new Set();
for (const file of loopFiles) {
  for (const target of edges.get(file) ?? []) {
    const rel = toRel(target);
    const segments = rel.split('/');
    if (segments[0] === 'packages') {
      if (segments[1] === 'core') {
        if (segments[3]) loopTargets.add(`core/${segments[3]}`);
      } else {
        loopTargets.add(`@rdk-moss/${segments[1]}`);
      }
      continue;
    }
    if (segments[1] !== 'core') loopTargets.add(segments[1]);
    else if (segments.length > 2) loopTargets.add(`core/${segments[2]}`);
  }
  for (const pkg of packageDeps.get(file) ?? []) loopTargets.add(pkg);
}
const loopAreaDeps = [...loopTargets].sort();
const loopForbidden = loopAreaDeps.filter((target) => LOOP_FORBIDDEN_TARGETS.has(target));

const report = {
  srcFiles: files.length,
  totalLines,
  importEdges: importEdges.length,
  largestFile: sizes[0] ?? { path: '', lines: 0 },
  filesOverLarge: filesOverLarge.map((file) => file.path),
  largeFileLines: LARGE_FILE_LINES,
  shimFiles,
  deadModules,
  loop: {
    files: loopFiles.length,
    lines: loopFiles.reduce((sum, file) => sum + countLogicLines(file), 0),
    areaDeps: loopAreaDeps,
    forbiddenDeps: loopForbidden,
  },
};

function budgetFrom(report) {
  return {
    note: 'Ratchet only. Lower a number in the same commit that earns it; never raise one to pass a change.',
    srcFiles: report.srcFiles,
    totalLines: report.totalLines,
    importEdges: report.importEdges,
    largestFileLines: report.largestFile.lines,
    largestFilePath: report.largestFile.path,
    filesOverLarge: report.filesOverLarge.length,
    shimFiles: report.shimFiles.length,
    deadModules: report.deadModules.length,
    loopFiles: report.loop.files,
    loopLines: report.loop.lines,
    loopAreaDeps: report.loop.areaDeps.length,
    loopForbiddenDeps: report.loop.forbiddenDeps.length,
  };
}

const failures = [];
if (update) {
  fs.writeFileSync(budgetPath, `${JSON.stringify(budgetFrom(report), null, 2)}\n`);
  if (!asJson) console.log(`[structure] budget written to ${toRel(budgetPath)}`);
}
if (fs.existsSync(budgetPath)) {
  const budget = JSON.parse(fs.readFileSync(budgetPath, 'utf8'));
  const checks = [
    ['totalLines', report.totalLines],
    ['filesOverLarge', report.filesOverLarge.length],
    ['shimFiles', report.shimFiles.length],
    ['deadModules', report.deadModules.length],
    ['loopFiles', report.loop.files],
    ['loopLines', report.loop.lines],
    ['loopAreaDeps', report.loop.areaDeps.length],
    ['loopForbiddenDeps', report.loop.forbiddenDeps.length],
  ];
  for (const [name, value] of checks) {
    const limit = budget[name];
    if (typeof limit === 'number' && value > limit) {
      failures.push(`${name} ${value} > budget ${limit}`);
    }
  }
  for (const name of ['largestFileLines']) {
    if (typeof budget[name] === 'number' && report.largestFile.lines > budget[name]) {
      failures.push(
        `largestFileLines ${report.largestFile.lines} (${report.largestFile.path}) > budget ${budget[name]}`
      );
    }
  }
}

if (asJson) {
  console.log(JSON.stringify({ report, failures }, null, 2));
} else {
  console.log(`[structure] src files ${report.srcFiles}, lines ${report.totalLines}`);
  console.log(
    `[structure] largest file ${report.largestFile.path} (${report.largestFile.lines} lines); ${report.filesOverLarge.length} file(s) over ${LARGE_FILE_LINES} lines`
  );
  console.log(
    `[structure] core/loop ${report.loop.files} files, ${report.loop.lines} lines, ${report.loop.areaDeps.length} area deps: ${report.loop.areaDeps.join(', ')}`
  );
  console.log(
    `[structure] shims ${report.shimFiles.length}; dead modules ${report.deadModules.length}`
  );
  if (report.deadModules.length > 0) {
    for (const dead of report.deadModules) console.log(`[structure]   dead: ${dead}`);
  }
  for (const failure of failures) console.log(`[structure] FAIL ${failure}`);
  if (failures.length === 0) console.log('[structure] ok');
}

if (!update && failures.length > 0) process.exitCode = 1;
