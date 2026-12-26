export function packageScripts(raw: string): Record<string, string> | null {
  try {
    const parsed = JSON.parse(raw) as { scripts?: unknown } | null;
    const scripts = parsed?.scripts;
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return {};
    return Object.fromEntries(
      Object.entries(scripts).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && entry[1].trim().length > 0
      )
    );
  } catch {
    return null;
  }
}

/** A choice for the host to review. Project scripts can execute arbitrary code. */
export function discoverProjectCommands(files: Readonly<Record<string, string>>) {
  const source = 'package.json';
  const raw = files[source];
  if (typeof raw !== 'string') return [];
  return Object.keys(packageScripts(raw) ?? {})
    .filter((name) => /^[a-zA-Z0-9_][a-zA-Z0-9_:.-]*$/.test(name))
    .map((label) => ({ label, command: 'npm run ' + label, source }));
}
