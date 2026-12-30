function readPackage(raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const manifest =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const scripts = manifest?.scripts;
  const entries =
    scripts && typeof scripts === 'object' && !Array.isArray(scripts)
      ? Object.entries(scripts)
      : [];
  return {
    manifest,
    scripts: Object.fromEntries(
      entries.filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && entry[1].trim().length > 0
      )
    ),
  };
}

export function packageScripts(raw: string): Record<string, string> | null {
  return readPackage(raw)?.scripts ?? null;
}

function scriptChoices(scripts: Record<string, string> | null, runner: 'npm' | 'pnpm') {
  return Object.keys(scripts ?? {})
    .filter((name) => /^[a-zA-Z0-9_][a-zA-Z0-9_:.-]*$/.test(name))
    .map((label) => ({ label, command: runner + ' run ' + label, source: 'package.json' }));
}

/** A choice for the host to review. Project scripts can execute arbitrary code. */
export function discoverProjectCommands(files: Readonly<Record<string, string>>) {
  const raw = files['package.json'];
  return typeof raw === 'string' ? scriptChoices(packageScripts(raw), 'npm') : [];
}

const composeFiles = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const makefiles = ['GNUmakefile', 'makefile', 'Makefile'];
/** Fixed markers the host may probe in the authorized project root. */
export const projectCommandFiles = Object.freeze([
  ...composeFiles,
  ...makefiles,
  '__main__.py',
  'CMakeLists.txt',
  'pnpm-lock.yaml',
  'package-lock.json',
]);

/** Pure discovery. The host confirms readable regular files and any unittest import. */
export function discoverProjectRunCommands({
  packageJson,
  entries,
  python,
  unittestFile,
}: {
  packageJson: string | null;
  entries: ReadonlySet<string>;
  python?: 'python' | 'python3';
  unittestFile?: string;
}): {
  commands: Array<{ label: string; command: string; source: string }>;
  emptyReason?: 'no-manifest' | 'invalid-manifest' | 'no-scripts';
} {
  const pkg = packageJson === null ? null : readPackage(packageJson);
  const manager = pkg?.manifest?.packageManager;
  const pnpm =
    typeof manager === 'string'
      ? manager.startsWith('pnpm@')
      : entries.has('pnpm-lock.yaml') && !entries.has('package-lock.json');
  const commands = scriptChoices(pkg?.scripts ?? null, pnpm ? 'pnpm' : 'npm');
  const add = (source: string, command: string, label = source) =>
    commands.push({ source, command, label });
  const interpreter = python === 'python' ? 'python' : 'python3';
  if (entries.has('__main__.py')) add('__main__.py', interpreter + ' .');
  if (entries.has('CMakeLists.txt')) {
    add('CMakeLists.txt', 'cmake -S . -B build && cmake --build build', 'CMake');
  } else {
    const makefile = makefiles.find((name) => entries.has(name));
    if (makefile) add(makefile, 'make', 'make');
  }
  const compose = composeFiles.find((name) => entries.has(name));
  if (compose) add(compose, 'docker compose -f ' + compose + ' up', 'Compose');
  if (
    !commands.length &&
    unittestFile &&
    entries.has(unittestFile) &&
    /^test[a-zA-Z0-9_]*\.py$/u.test(unittestFile)
  )
    add(unittestFile, interpreter + ' -m unittest discover --verbose', 'unittest');
  if (commands.length) return { commands };
  return {
    commands,
    emptyReason:
      packageJson === null ? 'no-manifest' : pkg?.manifest ? 'no-scripts' : 'invalid-manifest',
  };
}
