#!/usr/bin/env node
/**
 * Publish contract: what a consumer actually receives.
 *
 * Internal workspace packages are private and reach the tarball through the
 * root `bundleDependencies`: npm follows the workspace links and packs each
 * package by its own manifest. This probe runs the same `npm pack` a release
 * runs, against the tree as it stands, and inspects the file list. It must not
 * pack a prepared copy: an earlier version did, and the copy was clean while
 * the real tarball shipped 1,587 third-party files.
 *
 * Offline and cross-platform: it reads `npm pack --dry-run --json` (which lists
 * bundled dependency files) instead of extracting or installing the tarball.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureProcess, formatDuration } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const packagesDir = path.join(root, 'packages');
const require = createRequire(import.meta.url);

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[publish-contract] ok ${name}`);
}

function resolveNpmCli() {
  const fromEnv = process.env.npm_execpath;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    return require.resolve('npm/bin/npm-cli.js');
  } catch {
    // npm is not a local dependency; fall back to the Node install layout.
  }
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(
      path.dirname(process.execPath),
      '..',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js'
    ),
  ];
  // The `npm` on PATH is often a symlink straight to npm-cli.js (Homebrew
  // does exactly that), so resolve it before guessing layouts.
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['npm', 'npm.cmd']) {
      const candidate = path.join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      try {
        candidates.push(fs.realpathSync(candidate));
      } catch {
        // A broken PATH entry is not this probe's problem.
      }
    }
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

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

async function packDryRun(npmCli) {
  const result = await captureProcess(
    process.execPath,
    [npmCli, 'pack', '--ignore-scripts', '--dry-run', '--json'],
    { cwd: root, env: npmEnv, timeoutMs: 120_000 }
  );
  if (result.status !== 0) {
    throw new Error(
      `npm pack --dry-run exited ${result.status ?? result.signal}: ${result.stderr}`
    );
  }
  assert.ok(
    !/^\[verify\] gate:/m.test(result.stdout),
    'prepare ran during the dry-run pack; it would rebuild the tree inside the gate (set MOSS_SKIP_PREPARE=1)'
  );
  // The array opens on a line of its own, so anything npm printed before it
  // is skipped without guessing at offsets.
  const lines = result.stdout.split('\n');
  const start = lines.findIndex((line) => line === '[');
  if (start < 0) {
    throw new Error(`npm pack --dry-run printed no JSON: ${result.stdout.slice(0, 300)}`);
  }
  const parsed = JSON.parse(lines.slice(start).join('\n'));
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error('npm pack --dry-run JSON has no files list');
  }
  return entry;
}

const startedAt = Date.now();
// npm writes cache and config under the user home. Other verify stages run
// concurrently in this same process and one of them temporarily swaps HOME, so
// give npm a private home: the pack must not depend on, or write into, the
// machine's npm state. MOSS_SKIP_PREPARE keeps npm 10 from running `prepare`
// (and a clean build) when it packs despite --ignore-scripts.
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-publish-home-'));
const npmEnv = {
  ...process.env,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  npm_config_cache: path.join(isolatedHome, 'npm-cache'),
  MOSS_SKIP_PREPARE: '1',
};
const rootManifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const packages = internalPackages();
const npmCli = resolveNpmCli();
assert.ok(npmCli, 'npm cli not found; run this probe through `npm run verify`');

try {
  const pack = await packDryRun(npmCli);
  const files = new Set(pack.files.map((file) => file.path));
  assert.equal(
    [...files].filter((file) => file.startsWith('dist/contracts/')).length,
    0,
    'root dist still ships files of a package that moved out'
  );

  // ── the entry points a consumer needs ──
  for (const required of ['package.json', 'dist/cli.js', 'dist/index.js', 'bin/moss.cjs']) {
    assert.ok(files.has(required), `tarball is missing ${required}`);
  }
  assert.ok(files.has('dist/index.d.ts'), 'tarball is missing dist/index.d.ts (the SDK types)');
  for (const file of files) {
    assert.ok(!file.startsWith('src/'), `tarball ships source file ${file}`);
  }
  const unpackedMb = pack.unpackedSize / (1024 * 1024);
  assert.ok(
    unpackedMb < 16,
    `unpacked package is ${unpackedMb.toFixed(1)} MB, over the 16 MB budget`
  );
  ok(
    `tarball ships the CLI, SDK types, and no sources (${pack.entryCount} files, ${unpackedMb.toFixed(1)} MB unpacked)`
  );

  // ── private workspace packages are bundled, not just declared ──
  if (packages.length === 0) {
    console.log('[publish-contract] no internal packages yet; bundle checks skipped');
  } else {
    const bundled = new Set(
      rootManifest.bundleDependencies ?? rootManifest.bundledDependencies ?? []
    );
    for (const pkg of packages) {
      assert.ok(bundled.has(pkg.name), `package.json bundleDependencies is missing ${pkg.name}`);
      const declared = rootManifest.dependencies?.[pkg.name];
      assert.ok(declared, `package.json dependencies is missing ${pkg.name}`);
      assert.equal(
        declared,
        pkg.manifest.version,
        `root depends on ${pkg.name}@${declared} but the workspace package is ${pkg.manifest.version}`
      );
      assert.ok(
        files.has(`node_modules/${pkg.name}/package.json`),
        `tarball does not bundle ${pkg.name}; check root bundleDependencies and the workspace link`
      );
      const dist = [...files].some(
        (file) => file.startsWith(`node_modules/${pkg.name}/dist/`) && file.endsWith('.js')
      );
      assert.ok(dist, `bundled ${pkg.name} has no runtime dist files`);
    }
    ok(`all ${packages.length} private workspace package(s) are bundled into the tarball`);
  }

  // ── the tarball carries the product and nothing else ──
  // The root `files` exclusions do not reach bundled dependencies, and npm
  // bundles whatever a bundled package's manifest lists. Each internal package
  // therefore keeps its own exclusions and lists only its sibling packages;
  // these assertions hold that line on the real pack list.
  const buildState = [...files].filter((file) => file.endsWith('.tsbuildinfo'));
  assert.equal(buildState.length, 0, `tarball ships build state: ${buildState[0]}`);
  const thirdParty = [...files].filter(
    (file) => file.startsWith('node_modules/') && !file.startsWith('node_modules/@rdk-moss/')
  );
  assert.equal(thirdParty.length, 0, `tarball bundles a third-party dependency: ${thirdParty[0]}`);
  const bundledMaps = [...files].filter(
    (file) => file.startsWith('node_modules/') && file.endsWith('.map')
  );
  assert.equal(bundledMaps.length, 0, `bundled package ships source maps: ${bundledMaps[0]}`);
  ok('no build state, third-party dependencies, or source maps ride along');

  // ── packing is read-only ──
  for (const pkg of packages) {
    const link = path.join(root, 'node_modules', ...pkg.name.split('/'));
    assert.ok(
      fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(),
      `node_modules/${pkg.name} is no longer a workspace link; packing must not modify node_modules`
    );
  }
  console.log(
    `[publish-contract] PASS (${checks} checks) in ${formatDuration(Date.now() - startedAt)}`
  );
} finally {
  fs.rmSync(isolatedHome, { recursive: true, force: true });
}
