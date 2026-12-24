#!/usr/bin/env node
/**
 * Structural metrics for the first-party source tree, plus a ratchet budget.
 *
 * This is the measurement lever for the architecture cleanup: every cleanup
 * commit lowers a budget number, and any plain feature commit that worsens one
 * fails the `structure` verify stage. It reports only facts the source tree
 * proves: physical lines, file sizes, import reachability from the entry
 * points, how many distinct layers the core loop reaches into, and how many
 * compatibility shims remain.
 *
 * The tree is the root `src/` plus the `src/` of every workspace package. A split that only
 * moves lines from one to the other changes no budget number, which is the
 * point: the ratchet measures code, not where it lives.
 *
 *   node scripts/structure-metrics.mjs            # human summary + budget check
 *   node scripts/structure-metrics.mjs --json     # machine-readable report
 *   node scripts/structure-metrics.mjs --update   # rewrite the budget from the tree
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const budgetPath = path.join(root, 'scripts', 'structure-budget.json');
const require = createRequire(import.meta.url);
const ts = require('typescript');

const args = new Set(process.argv.slice(2));
const asJson = args.has('--json');
const update = args.has('--update');

const srcRoot = path.join(root, 'src');
const ENTRIES = ['src/index.ts', 'src/cli.ts', 'src/cli-main.ts'];

/** Every first-party TypeScript root: the package itself and its workspace packages. */
function sourceRoots() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const roots = new Map([[manifest.name, srcRoot]]);
  const packagesDir = path.join(root, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(packagesDir, entry.name, 'package.json');
      if (!fs.existsSync(manifestPath)) continue;
      roots.set(
        JSON.parse(fs.readFileSync(manifestPath, 'utf8')).name,
        path.join(packagesDir, entry.name, 'src')
      );
    }
  }
  return roots;
}
const packageSources = sourceRoots();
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
/** Packages the turn engine may load at runtime, besides its own files. */
const LOOP_RUNTIME_PACKAGES = new Set([
  '@rdk-moss/contracts',
  '@rdk-moss/foundation',
  '@rdk-moss/ai',
  '@rdk-moss/context',
]);
/** The pure tool protocol helpers under core/tools the engine may load. Keep in step with `moss/boundary-loop-engine`. */
const LOOP_RUNTIME_TOOL_MODULES = new Set([
  'message-convert',
  'open-url-web-fetch-guard',
  'tool-idempotent-replay',
  'tool-loop-guard',
  'tool-pipeline',
  'tool-result-roundtrip-guard',
  'provider-tool-declarations',
]);

/** Whether a first-party file is something the engine may load at runtime. */
function engineMayLoad(target) {
  const segments = toRel(target).split('/');
  if (segments[0] === 'packages' && segments[1] === 'core') {
    if (segments[3] === 'loop') return true;
    return (
      segments[3] === 'tools' && LOOP_RUNTIME_TOOL_MODULES.has(segments[4].replace(/\.tsx?$/, ''))
    );
  }
  return segments[0] === 'packages'
    ? LOOP_RUNTIME_PACKAGES.has(`@rdk-moss/${segments[1]}`)
    : LOOP_RUNTIME_PACKAGES.has('@rdk-moss/agent');
}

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

function sourceFile(base) {
  const candidates = [];
  if (/\.(js|ts|tsx)$/.test(base)) {
    candidates.push(base.replace(/\.(js|tsx)$/, '.ts'), base.replace(/\.js$/, '.tsx'));
  }
  candidates.push(`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'));
  return candidates.find(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()
  );
}

/**
 * The source file a specifier names, for the two forms first-party code uses:
 * a relative path, or a workspace package by name (`@rdk-moss/core/agent/x.js`).
 * Bare package names (`@rdk-moss/core`) resolve to the package's index.
 */
function resolveSpecifier(fromFile, specifier) {
  if (specifier.startsWith('.')) {
    return sourceFile(path.resolve(path.dirname(fromFile), specifier));
  }
  const [scope, name, ...rest] = specifier.split('/');
  const packageRoot = packageSources.get(`${scope}/${name}`);
  if (!packageRoot) return undefined;
  const base =
    rest.length === 0 ? path.join(packageRoot, 'index') : path.join(packageRoot, ...rest);
  return sourceFile(base);
}

/**
 * Specifiers the module loads at runtime: everything except `import type`
 * and imports whose bindings are all types. Inline `import('x').T` types do
 * not load anything and are not matched.
 */
function runtimeSpecifiers(file) {
  const text = fs.readFileSync(file, 'utf8');
  const specifiers = new Set();
  for (const match of text.matchAll(
    /import\s+(type\s+)?([\w$]+|\*\s+as\s+[\w$]+|\{[^}]*\})(?:\s*,\s*\{[^}]*\})?\s+from\s+['"]([^'"]+)['"]/g
  )) {
    if (match[1]) continue;
    const bindings = match[2];
    const allTypes =
      bindings.startsWith('{') &&
      bindings
        .slice(1, -1)
        .split(',')
        .map((binding) => binding.trim())
        .filter(Boolean)
        .every((binding) => binding.startsWith('type '));
    if (!allTypes) specifiers.add(match[3]);
  }
  // `import('x').T` and `import('x')<T>` are type positions and load nothing.
  // `import('x').then(...)` is a real load.
  for (const match of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const after = text.slice(match.index + match[0].length);
    if (/^\s*\.\s*(?!then\b|catch\b|finally\b)[A-Za-z_$]/.test(after) || /^\s*</.test(after)) {
      continue;
    }
    specifiers.add(match[1]);
  }
  return [...specifiers];
}

/**
 * Cycles in the runtime import graph: the edges a module load follows, which
 * is every `import` except type-only ones. A cycle is not always a bug, but
 * it is where "cannot access before initialization" comes from. The budget
 * holds this line, so a split cannot add one unnoticed.
 */
function importCycles() {
  const graph = new Map();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const deps = new Set();
    for (const match of text.matchAll(/^import (type )?([^;]*?)from '([^']+)';/gm)) {
      if (match[1]) continue;
      const clause = match[2].trim();
      if (clause.startsWith('{')) {
        const names = clause
          .slice(1, -1)
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean);
        if (names.length > 0 && names.every((name) => name.startsWith('type '))) continue;
      }
      const target = resolveSpecifier(file, match[3]);
      if (target) deps.add(target);
    }
    for (const match of text.matchAll(
      /^\s*(?:const|let)\s*\{[^}]*\}\s*=\s*await import\('([^']+)'\)/gm
    )) {
      const target = resolveSpecifier(file, match[1]);
      if (target) deps.add(target);
    }
    graph.set(file, deps);
  }
  const state = new Map();
  const found = new Set();
  const visit = (node, stack) => {
    if (state.get(node) === 1) {
      // Canonical form: start at the smallest member and do not repeat it.
      const members = stack.slice(stack.indexOf(node)).map(toRel);
      const start = members.indexOf([...members].sort()[0]);
      found.add([...members.slice(start), ...members.slice(0, start)].join(' -> '));
      return;
    }
    if (state.get(node) === 2) return;
    state.set(node, 1);
    for (const next of graph.get(node) ?? []) visit(next, [...stack, node]);
    state.set(node, 2);
  };
  for (const node of files) visit(node, []);
  return [...found].sort();
}

/**
 * Two directions that must stay at zero. The TUI is loaded on demand, so the
 * rest of the CLI may reach it only through a dynamic `import()`; a static
 import means ink's graph is back on every startup path. The SDK entry is the
 * public library and exports the packages; it does not reach into the CLI,
 * which is the host that uses the library.
 */
function seamViolations() {
  const tuiDir = path.join(root, 'src/cli/tui') + path.sep;
  const cliDir = path.join(root, 'src/cli') + path.sep;
  const sdkEntry = path.join(root, 'src/index.ts');
  const cliIntoTui = [];
  const sdkIntoCli = [];
  // `files` are absolute already.
  for (const abs of files) {
    const inTui = abs.startsWith(tuiDir);
    const inCli = abs.startsWith(cliDir);
    if (!inCli && abs !== sdkEntry) continue;
    const text = fs.readFileSync(abs, 'utf8');
    for (const match of text.matchAll(/^import (type )?([^;]*?)from '([^']+)';/gm)) {
      const target = resolveSpecifier(abs, match[3]);
      if (!target) continue;
      if (!inTui && inCli && target.startsWith(tuiDir))
        cliIntoTui.push(`${toRel(abs)} -> ${toRel(target)}`);
      if (abs === sdkEntry && target.startsWith(cliDir))
        sdkIntoCli.push(`${toRel(abs)} -> ${toRel(target)}`);
    }
  }
  return { cliIntoTui, sdkIntoCli };
}

/** The area a first-party file belongs to, as the loop metrics name it. */
function areaOf(target) {
  const segments = toRel(target).split('/');
  if (segments[0] === 'packages') {
    return segments[1] === 'core' ? `core/${segments[3]}` : `@rdk-moss/${segments[1]}`;
  }
  return segments[0] === 'src' && segments.length > 1 ? segments[1] : null;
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

const files = [...packageSources.values()].filter((dir) => fs.existsSync(dir)).flatMap(walk);
const fileSet = new Set(files);
const edges = new Map();
const packageDeps = new Map();
const importEdges = [];
for (const file of files) {
  const resolved = [];
  const external = new Set();
  for (const specifier of importedSpecifiers(file)) {
    if (specifier.startsWith('@rdk-moss/')) {
      external.add(specifier.split('/').slice(0, 2).join('/'));
    }
    // A package import is an edge like any other, so reachability crosses
    // package boundaries and a package file nothing reaches is dead code.
    const target = resolveSpecifier(file, specifier);
    if (!target || !fileSet.has(target)) continue;
    resolved.push(target);
    importEdges.push({ from: toRel(file), to: toRel(target) });
  }
  edges.set(file, resolved);
  packageDeps.set(file, external);
}

// Reachability from the package-root SDK and the CLI entry, across packages.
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

// Coupling: distinct areas and packages the turn engine (core/loop) reaches into.
const loopDir = path.join(root, 'packages/core/src/loop');
const loopFiles = fs.existsSync(loopDir)
  ? walk(loopDir).filter((file) => file.endsWith('.ts'))
  : [];
const loopTargets = new Set();
for (const file of loopFiles) {
  for (const target of edges.get(file) ?? []) {
    const label = areaOf(target);
    if (label) loopTargets.add(label);
  }
  for (const pkg of packageDeps.get(file) ?? []) loopTargets.add(pkg);
}
const loopAreaDeps = [...loopTargets].sort();
const loopForbiddenLabels = new Set();
for (const file of loopFiles) {
  for (const specifier of runtimeSpecifiers(file)) {
    const target = resolveSpecifier(file, specifier);
    if (target ? !engineMayLoad(target) : specifier.startsWith('@rdk-moss/')) {
      loopForbiddenLabels.add(target ? toRel(target).replace(/\.tsx?$/, '.js') : specifier);
    }
  }
}
const loopForbidden = [...loopForbiddenLabels].sort();

const importCycleList = importCycles();
const seams = seamViolations();
const report = {
  srcFiles: files.length,
  totalLines,
  importEdges: importEdges.length,
  largestFile: sizes[0] ?? { path: '', lines: 0 },
  filesOverLarge: filesOverLarge.map((file) => file.path),
  largeFileLines: LARGE_FILE_LINES,
  shimFiles,
  deadModules,
  importCycles: importCycleList,
  cliIntoTui: seams.cliIntoTui,
  sdkIntoCli: seams.sdkIntoCli,
  loop: {
    files: loopFiles.length,
    lines: loopFiles.reduce((sum, file) => sum + countLogicLines(file), 0),
    areaDeps: loopAreaDeps,
    forbiddenDeps: loopForbidden,
  },
};

function budgetFrom(report) {
  return {
    note: 'Ratchet over src/ and every packages/*/src. Lower a number in the same commit that earns it; never raise one to pass a change. Moving code between roots changes nothing.',
    srcFiles: report.srcFiles,
    totalLines: report.totalLines,
    importEdges: report.importEdges,
    largestFileLines: report.largestFile.lines,
    largestFilePath: report.largestFile.path,
    filesOverLarge: report.filesOverLarge.length,
    shimFiles: report.shimFiles.length,
    deadModules: report.deadModules.length,
    importCycles: report.importCycles.length,
    cliIntoTui: report.cliIntoTui.length,
    sdkIntoCli: report.sdkIntoCli.length,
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
    ['importCycles', report.importCycles.length],
    ['cliIntoTui', report.cliIntoTui.length],
    ['sdkIntoCli', report.sdkIntoCli.length],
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
  console.log(
    `[structure] sources ${report.srcFiles} files, ${report.totalLines} lines (src/ + packages/)`
  );
  console.log(
    `[structure] largest file ${report.largestFile.path} (${report.largestFile.lines} lines); ${report.filesOverLarge.length} file(s) over ${LARGE_FILE_LINES} lines`
  );
  console.log(
    `[structure] core/loop ${report.loop.files} files, ${report.loop.lines} lines, ${report.loop.areaDeps.length} area deps: ${report.loop.areaDeps.join(', ')}`
  );
  console.log(
    `[structure] shims ${report.shimFiles.length}; dead modules ${report.deadModules.length}; runtime import cycles ${report.importCycles.length}`
  );
  if (report.deadModules.length > 0) {
    for (const dead of report.deadModules) console.log(`[structure]   dead: ${dead}`);
  }
  if (process.env.STRUCTURE_LIST_CYCLES) {
    for (const cycle of report.importCycles) console.log(`[structure]   cycle: ${cycle}`);
  }
  for (const edge of report.cliIntoTui)
    console.log(`[structure]   static import of the TUI: ${edge}`);
  for (const edge of report.sdkIntoCli)
    console.log(`[structure]   SDK entry imports the CLI: ${edge}`);
  for (const failure of failures) console.log(`[structure] FAIL ${failure}`);
  if (failures.length === 0) console.log('[structure] ok');
}

if (!update && failures.length > 0) process.exitCode = 1;
