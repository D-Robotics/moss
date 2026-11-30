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
    fs.mkdirSync(path.dirname(target), { recursive: true });
    removeTarget(target);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(pkg.dir, 'package.json'), path.join(target, 'package.json'));
    fs.cpSync(path.join(pkg.dir, 'dist'), path.join(target, 'dist'), { recursive: true });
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
