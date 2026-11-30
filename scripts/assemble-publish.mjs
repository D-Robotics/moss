#!/usr/bin/env node
/**
 * Assemble the publish tree for `npm pack`.
 *
 * Internal workspace packages under `packages/` are private. npm does not pack
 * workspace symlinks into `bundleDependencies`, but it does pack real
 * directories. So before packing we replace each `node_modules/@rdk-moss/<name>`
 * symlink with a real copy of the package's manifest and built `dist/`, and
 * after packing we restore the workspace symlinks.
 *
 *   node scripts/assemble-publish.mjs            # prepare (default)
 *   node scripts/assemble-publish.mjs --restore  # undo prepare
 *
 * `scripts/verify/publish-contract.mjs` runs both and inspects the dry-run file
 * list, so this assembler cannot silently rot.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const packagesDir = path.join(root, 'packages');
const nodeModules = path.join(root, 'node_modules');
const restore = process.argv.includes('--restore');

function internalPackages() {
  if (!fs.existsSync(packagesDir)) return [];
  const packages = [];
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@rdk-moss/')) continue;
    packages.push({ name: manifest.name, dir, manifest });
  }
  return packages;
}

function packageTarget(name) {
  return path.join(nodeModules, ...name.split('/'));
}

function removeTarget(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) fs.unlinkSync(target);
  else fs.rmSync(target, { recursive: true, force: true });
}

/**
 * The root `files` policy only governs the root package. A bundled dependency
 * is packed by its own manifest, so a staged internal package would otherwise
 * ship build state and source maps the root already excludes. The negated
 * `!dist/...` patterns of the root are the single source of truth; turn them
 * into matchers over paths relative to a dist directory.
 */
function distExclusions(rootManifest) {
  const matchers = [];
  for (const entry of rootManifest.files ?? []) {
    if (typeof entry !== 'string' || !entry.startsWith('!dist/')) continue;
    const segments = entry.slice('!dist/'.length).split('/');
    const unsupported = segments.some(
      (segment, index) =>
        (segment === '**' && index === segments.length - 1) ||
        (segment !== '**' && (segment.includes('**') || !/^[A-Za-z0-9._*-]+$/.test(segment)))
    );
    if (unsupported) {
      throw new Error(
        `unsupported files exclusion ${entry}: the assembler understands '**/' and '*' only`
      );
    }
    const body = entry
      .slice('!dist/'.length)
      .split('**/')
      .map((segment) => segment.replaceAll('.', '\\.').replaceAll('*', '[^/]*'))
      .join('(?:.*/)?');
    matchers.push(new RegExp(`^(?:${body})$`));
  }
  return (relative) => matchers.some((matcher) => matcher.test(relative));
}

/**
 * The shipped copy of an internal package is a module folder inside the main
 * tarball, not an independently installable package. Third-party runtime
 * dependencies are declared once by the root; listing them here makes npm
 * bundle them a second time, inside the tarball.
 */
function stagedManifest(manifest) {
  const staged = {};
  for (const key of ['name', 'version', 'type', 'main', 'types', 'exports', 'files']) {
    if (manifest[key] !== undefined) staged[key] = manifest[key];
  }
  const siblings = Object.fromEntries(
    Object.entries(manifest.dependencies ?? {}).filter(([name]) => name.startsWith('@rdk-moss/'))
  );
  if (Object.keys(siblings).length > 0) staged.dependencies = siblings;
  return staged;
}

function prepare() {
  const packages = internalPackages();
  if (packages.length === 0) {
    console.log('[publish] no internal packages to assemble');
    return;
  }
  const rootManifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const bundled = new Set(
    rootManifest.bundleDependencies ?? rootManifest.bundledDependencies ?? []
  );
  const excluded = distExclusions(rootManifest);
  for (const pkg of packages) {
    if (!bundled.has(pkg.name)) {
      throw new Error(
        `package.json bundleDependencies is missing ${pkg.name}; npm pack would ship an unloadable package`
      );
    }
    if (!fs.existsSync(path.join(pkg.dir, 'dist'))) {
      throw new Error(`${pkg.name} has no dist/; build the packages before packing`);
    }
    const target = packageTarget(pkg.name);
    const sourceDist = path.join(pkg.dir, 'dist');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    removeTarget(target);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(
      path.join(target, 'package.json'),
      `${JSON.stringify(stagedManifest(pkg.manifest), null, 2)}\n`
    );
    fs.cpSync(sourceDist, path.join(target, 'dist'), {
      recursive: true,
      filter: (source) => !excluded(path.relative(sourceDist, source).split(path.sep).join('/')),
    });
    for (const extra of ['README.md', 'LICENSE']) {
      const source = path.join(pkg.dir, extra);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(target, extra));
    }
    console.log(`[publish] assembled ${pkg.name}`);
  }
}

function restoreWorkspaceLinks() {
  const packages = internalPackages();
  if (packages.length === 0) {
    console.log('[publish] no internal packages to restore');
    return;
  }
  for (const pkg of packages) {
    const target = packageTarget(pkg.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    removeTarget(target);
    fs.symlinkSync(path.relative(path.dirname(target), pkg.dir), target, 'junction');
    console.log(`[publish] restored workspace link ${pkg.name}`);
  }
}

try {
  if (restore) restoreWorkspaceLinks();
  else prepare();
} catch (error) {
  console.error(`[publish] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
