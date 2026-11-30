/**
 * Build stage: emit `dist/` from `src/`.
 *
 * Incremental by default (keeps `dist/` warm, sweeps outputs whose source is
 * gone). `--clean` removes `dist/` first, which is what `npm run build` does.
 * The TypeScript incremental state lives in `<root>/.cache/`, i.e. inside the
 * checkout that owns the `dist/` it describes. It must not live under
 * `node_modules/`: parallel worktrees symlink `node_modules` to one shared copy,
 * so a cache there would let one worktree's file signatures make another
 * worktree's incremental build skip emitting its own `dist/` (observed: a
 * merged `task list` change silently kept the old build and failed a probe).
 * `.cache/` is gitignored. `--clean` removes it and every `dist/`; each
 * package keeps its own build info inside its `dist/`, so it goes with it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { formatDuration, runProcess } from '../lib/proc.mjs';
import { resolveNodeModulesTool } from '../lib/resolve-tool.mjs';

const SRC_EXTENSIONS = ['.ts', '.tsx'];

function hasSource(srcDir, rel) {
  let base = rel;
  if (base.endsWith('.d.ts.map')) base = base.slice(0, -'.d.ts.map'.length);
  else if (base.endsWith('.js.map')) base = base.slice(0, -'.js.map'.length);
  else if (base.endsWith('.d.ts')) base = base.slice(0, -'.d.ts'.length);
  else if (base.endsWith('.js')) base = base.slice(0, -'.js'.length);
  else return true;
  return SRC_EXTENSIONS.some((ext) => fs.existsSync(path.join(srcDir, `${base}${ext}`)));
}

/**
 * One compile target: the sources a project compiles and the directory its
 * tsconfig emits to. The root project comes first, then every workspace package.
 * `outDir` and `rootDir` are read from the tsconfig so nothing here assumes a
 * directory is called `dist`.
 */
function compileTargets(root) {
  const target = (dir, configName) => {
    const config = JSON.parse(fs.readFileSync(path.join(dir, configName), 'utf8'));
    const { outDir, rootDir } = config.compilerOptions ?? {};
    if (typeof outDir !== 'string' || typeof rootDir !== 'string') {
      throw new Error(`${configName} in ${dir} must set compilerOptions.outDir and rootDir`);
    }
    return { srcDir: path.resolve(dir, rootDir), distDir: path.resolve(dir, outDir) };
  };
  const targets = [target(root, 'tsconfig.build.json')];
  const packagesDir = path.join(root, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(packagesDir, entry.name);
      if (fs.existsSync(path.join(dir, 'tsconfig.json')))
        targets.push(target(dir, 'tsconfig.json'));
    }
  }
  return targets;
}

/**
 * Output files a target must have produced: one `.js` and one `.d.ts` for
 * every `.ts`/`.tsx` source. `__tests__` mirrors the exclude in
 * tsconfig.build.json: those sources are never compiled, so they expect no
 * output.
 */
function missingOutputs(target, root) {
  const missing = [];
  if (!fs.existsSync(target.srcDir)) return missing;
  const stack = [target.srcDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') stack.push(file);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
      const base = path
        .join(target.distDir, path.relative(target.srcDir, file))
        .replace(/\.tsx?$/, '');
      for (const output of [`${base}.js`, `${base}.d.ts`]) {
        if (!fs.existsSync(output)) missing.push(path.relative(root, output));
      }
    }
  }
  return missing;
}

/** Remove outputs whose source is gone. Returns how many were removed. */
function sweepStaleOutputs(distDir, srcDir) {
  if (!fs.existsSync(distDir)) return 0;
  let removed = 0;
  const stack = [distDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(file);
        continue;
      }
      if (!entry.isFile()) continue;
      if (hasSource(srcDir, path.relative(distDir, file))) continue;
      fs.rmSync(file);
      removed += 1;
    }
  }
  return removed;
}

export const stage = {
  name: 'build',
  requires: [],
  description: 'compile the workspace projects into dist/ (incremental by default)',
  async run(context) {
    const root = context.root;
    const targets = compileTargets(root);
    const { distDir } = targets[0];
    const buildInfo = path.join(root, '.cache', 'moss.tsbuildinfo');
    // Walk up from the checkout: an npm workspace consumer hoists typescript to
    // its repo root, so `<root>/node_modules/typescript` may not exist.
    const tsc = resolveNodeModulesTool(root, 'typescript', 'lib', 'tsc.js');
    if (!tsc) {
      return { ok: false, detail: 'typescript is not installed (run npm ci)' };
    }

    if (context.clean) {
      // A clean build must also drop the incremental state: otherwise tsc
      // believes the deleted outputs are up to date and emits nothing.
      fs.rmSync(buildInfo, { force: true });
      for (const target of targets) {
        fs.rmSync(target.distDir, { recursive: true, force: true });
      }
    }
    fs.rmSync(path.join(distDir, '.tsbuildinfo'), { force: true });

    const startedAt = Date.now();
    // One project build: `tsc -b` compiles workspace projects in reference order
    // and no-ops entirely when every project is up to date. Warm runs are a
    // fraction of a second, which keeps the CI gate budget about the probes.
    //
    // Two things make an incremental result untrustworthy, and both are checked
    // against the sources rather than against tsc's own state.
    //
    // A deleted output: `tsc -b` trusts its build info over the presence of
    // output files, so a deleted `.js` next to intact build info reads as up to
    // date and stays missing (observed with a composite package).
    //
    // A deleted source: its output stays behind as an orphan, and `tsc -b` still
    // considers the projects that import it up to date because no other output
    // changed. The orphan would keep resolving for the type checker and at
    // runtime, hiding the dangling import. Sweep orphans first and let either
    // condition force one full rebuild, so the dangling import fails here.
    const orphans = targets.reduce(
      (sum, target) => sum + sweepStaleOutputs(target.distDir, target.srcDir),
      0
    );
    const missingBefore = targets.flatMap((target) => missingOutputs(target, root));
    const force = context.clean || missingBefore.length > 0 || orphans > 0;
    if (force && !context.clean) {
      const reasons = [
        missingBefore.length > 0
          ? `${missingBefore.length} output file(s) missing, e.g. ${missingBefore.slice(0, 3).join(', ')}`
          : '',
        orphans > 0 ? `${orphans} orphaned output file(s) without a source` : '',
      ].filter(Boolean);
      console.warn(`[build] ${reasons.join('; ')}; rebuilding all projects`);
    }
    const compiled = await runProcess(
      process.execPath,
      [tsc, '-b', 'tsconfig.build.json', '--pretty', 'false', ...(force ? ['--force'] : [])],
      { cwd: root, stdio: 'inherit' }
    );
    if (compiled.error) {
      return { ok: false, detail: `tsc failed to start: ${compiled.error.message}` };
    }
    if (compiled.status !== 0) {
      return { ok: false, detail: `tsc exited ${compiled.status ?? compiled.signal}` };
    }
    const missingAfter = targets.flatMap((target) => missingOutputs(target, root));
    if (missingAfter.length > 0) {
      return {
        ok: false,
        detail: `the build did not produce ${missingAfter.length} expected file(s), e.g. ${missingAfter.slice(0, 3).join(', ')}`,
      };
    }

    // Optional worker is shipped inside the existing dist closure, from one canonical source.
    const hermitOutput = path.join(distDir, 'integrations', 'hermit');
    fs.mkdirSync(hermitOutput, { recursive: true });
    for (const name of ['worker.py', 'requirements.lock', 'requirements-gepa.lock', 'README.md']) {
      fs.copyFileSync(
        path.join(root, 'integrations', 'hermit', name),
        path.join(hermitOutput, name)
      );
    }

    const stamp = await runProcess(
      process.execPath,
      [path.join(root, 'scripts', 'write-build-stamp.mjs')],
      {
        cwd: root,
        stdio: 'inherit',
      }
    );
    if (stamp.error) {
      return { ok: false, detail: `build stamp failed to start: ${stamp.error.message}` };
    }
    if (stamp.status !== 0) {
      return { ok: false, detail: `build stamp exited ${stamp.status ?? stamp.signal}` };
    }
    fs.chmodSync(path.join(distDir, 'cli.js'), 0o755);

    console.log(
      `[build] ${context.clean ? 'clean' : force ? 'forced' : 'incremental'} build ok in ${formatDuration(Date.now() - startedAt)}`
    );
    return { ok: true };
  },
};
