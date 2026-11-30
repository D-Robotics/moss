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
 * `.cache/` is gitignored and swept by `--clean`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { formatDuration, runProcess } from '../lib/proc.mjs';
import { resolveNodeModulesTool } from '../lib/resolve-tool.mjs';
import { distResolve } from '../lib/dist-resolve.mjs';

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
 * Workspace packages build in dependency order: a package's tsconfig resolves
 * its internal dependencies through their built declarations, so contracts
 * must emit before foundation, and so on.
 */
function orderPackageProjects(root, packagesDir) {
  if (!fs.existsSync(packagesDir)) return [];
  const manifests = new Map();
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof manifest.name !== 'string') continue;
    manifests.set(manifest.name, {
      dir,
      project: path.join('packages', entry.name, 'tsconfig.json'),
      deps: Object.keys(manifest.dependencies ?? {}),
    });
  }
  const byName = new Map([...manifests].map(([name, value]) => [name, value]));
  const ordered = [];
  const state = new Map();
  const visit = (name) => {
    const current = state.get(name);
    if (current === 'done') return;
    if (current === 'visiting') throw new Error(`workspace package dependency cycle at ${name}`);
    state.set(name, 'visiting');
    const entry = byName.get(name);
    if (!entry) throw new Error(`unknown workspace package dependency: ${name}`);
    for (const dep of entry.deps) {
      if (byName.has(dep)) visit(dep);
      else if (/^@rdk-moss\//.test(dep)) {
        throw new Error(`unknown workspace package dependency ${dep} of ${name}`);
      }
    }
    state.set(name, 'done');
    ordered.push(entry);
  };
  for (const name of [...byName.keys()].sort()) {
    if (!fs.existsSync(path.join(root, byName.get(name).project))) continue;
    visit(name);
  }
  return ordered.map((entry) => entry.project);
}

function sweepStaleOutputs(distDir, srcDir) {
  if (!fs.existsSync(distDir)) return;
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
      if (!hasSource(srcDir, path.relative(distDir, file))) fs.rmSync(file);
    }
  }
}

export const stage = {
  name: 'build',
  requires: [],
  description: 'compile src/ into dist/ (incremental by default)',
  async run(context) {
    const root = context.root;
    const distDir = distResolve(root, '');
    const srcDir = path.join(root, 'src');
    const buildInfoDir = path.join(root, '.cache');
    const buildInfo = path.join(buildInfoDir, 'moss.tsbuildinfo');
    // Walk up from the checkout: an npm workspace consumer hoists typescript to
    // its repo root, so `<root>/node_modules/typescript` may not exist.
    const tsc = resolveNodeModulesTool(root, 'typescript', 'lib', 'tsc.js');
    if (!tsc) {
      return { ok: false, detail: 'typescript is not installed (run npm ci)' };
    }

    const packagesDir = path.join(root, 'packages');
    const packageProjects = orderPackageProjects(root, packagesDir);

    if (context.clean) {
      // A clean build must also drop the incremental state: otherwise tsc
      // believes the deleted outputs are up to date and emits nothing.
      fs.rmSync(distDir, { recursive: true, force: true });
      fs.rmSync(buildInfo, { force: true });
      for (const project of packageProjects) {
        fs.rmSync(path.join(root, path.dirname(project), 'dist'), { recursive: true, force: true });
      }
    }
    fs.mkdirSync(buildInfoDir, { recursive: true });
    fs.rmSync(path.join(distDir, '.tsbuildinfo'), { force: true });

    const startedAt = Date.now();
    // Internal workspace packages build first; the root program resolves them
    // through their package.json exports (dist declarations).
    for (const project of packageProjects) {
      const result = await runProcess(process.execPath, [tsc, '-p', project, '--pretty', 'false'], {
        cwd: root,
        stdio: 'inherit',
      });
      if (result.error) {
        return { ok: false, detail: `tsc failed to start for ${project}: ${result.error.message}` };
      }
      if (result.status !== 0) {
        return { ok: false, detail: `tsc exited ${result.status ?? result.signal} for ${project}` };
      }
    }
    const compile = () =>
      runProcess(
        process.execPath,
        [
          tsc,
          '-p',
          'tsconfig.build.json',
          '--pretty',
          'false',
          '--incremental',
          '--tsBuildInfoFile',
          buildInfo,
        ],
        { cwd: root, stdio: 'inherit' }
      );
    let compiled = await compile();
    if (compiled.error) {
      return { ok: false, detail: `tsc failed to start: ${compiled.error.message}` };
    }
    if (compiled.status !== 0) {
      return { ok: false, detail: `tsc exited ${compiled.status ?? compiled.signal}` };
    }

    // An interrupted build can leave build info that claims outputs exist.
    // Detect the missing entry point and fall back to one clean rebuild.
    if (!fs.existsSync(path.join(distDir, 'cli.js')) && !context.clean) {
      console.warn('[build] dist/cli.js missing after incremental build; rebuilding clean');
      fs.rmSync(distDir, { recursive: true, force: true });
      fs.rmSync(buildInfo, { force: true });
      compiled = await compile();
      if (compiled.error) {
        return { ok: false, detail: `clean rebuild failed to start: ${compiled.error.message}` };
      }
      if (compiled.status !== 0) {
        return { ok: false, detail: `clean rebuild exited ${compiled.status ?? compiled.signal}` };
      }
    }
    if (!fs.existsSync(path.join(distDir, 'cli.js'))) {
      return { ok: false, detail: 'dist/cli.js was not produced by the build' };
    }

    sweepStaleOutputs(distDir, srcDir);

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
      `[build] ${context.clean ? 'clean' : 'incremental'} build ok in ${formatDuration(Date.now() - startedAt)}`
    );
    return { ok: true };
  },
};
