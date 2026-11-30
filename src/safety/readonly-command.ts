/**
 * Read-only shell command classification for the approval fast path.
 *
 * The approval layer may skip the confirmation prompt for a `exec` call only
 * when the whole command line is provably read-only. Anything that can write,
 * resolve a shell variable, reach outside the workspace, or run a program the
 * model chose is not read-only; callers then confirm it.
 */
import { isCommandDangerous } from './channel-safety.js';
import { commandHasExecCapableRead } from './exec-capable-read.js';
import { shellCommandHasOpaqueWrite } from './shell-write-sandbox.js';

function tokenizeReadonlyShellCommand(command: string): string[] | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const tokens: string[] = [];
  let token = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const char of trimmed) {
    if (escaping) {
      token += char;
      escaping = false;
      continue;
    }

    if (char === '\\') {
      escaping = true;
      continue;
    }

    if (char === '$') return undefined;

    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        token += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (
      char === ';' ||
      char === '&' ||
      char === '|' ||
      char === '<' ||
      char === '>' ||
      char === '`'
    ) {
      return undefined;
    }

    if (/\s/.test(char)) {
      if (token) {
        tokens.push(token);
        token = '';
      }
      continue;
    }

    token += char;
  }

  if (escaping || quote) return undefined;
  if (token) tokens.push(token);
  return tokens.length > 0 ? tokens : undefined;
}

function hasUnsafePathArgument(tokens: readonly string[]): boolean {
  return tokens.some((token) => {
    if (!token || token === '--') return false;
    const normalized = token.replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(normalized)) return true;
    if (normalized.startsWith('/') || normalized.startsWith('~')) return true;
    if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../'))
      return true;
    if (token.startsWith('-')) {
      return /=(?:\/|~|[A-Za-z]:[\\/])/.test(token) || token.includes('../');
    }
    return false;
  });
}

function isReadonlyTail(tokens: readonly string[]): boolean {
  return !tokens.some(
    (token) => token === '-f' || token === '--follow' || token.startsWith('--follow=')
  );
}

function isReadonlySed(tokens: readonly string[]): boolean {
  if (
    tokens.some(
      (token) =>
        token === '-i' ||
        token.startsWith('-i') ||
        token === '--in-place' ||
        token.startsWith('--in-place=')
    )
  )
    return false;

  return true;
}

function isReadonlyFind(tokens: readonly string[]): boolean {
  const mutatingPredicates = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir']);
  return tokens.every((token) => !mutatingPredicates.has(token));
}

function isReadonlyGit(tokens: readonly string[]): boolean {
  const subcommand = tokens[1];
  if (!subcommand) return false;
  if (subcommand === 'branch') {
    const mutatingOptions = new Set([
      '-d',
      '-D',
      '-m',
      '-M',
      '-c',
      '-C',
      '--delete',
      '--move',
      '--copy',
      '--set-upstream-to',
      '--unset-upstream',
    ]);
    return tokens.slice(2).every((token) => token.startsWith('-') && !mutatingOptions.has(token));
  }
  if (subcommand === 'remote') {
    return tokens.length === 2 || (tokens.length === 3 && tokens[2] === '-v');
  }
  return new Set([
    'status',
    'diff',
    'log',
    'show',
    'rev-parse',
    'ls-files',
    'grep',
    'blame',
    'describe',
  ]).has(subcommand);
}

/**
 * Split `a && b`, `a || b`, `a; b`, `a | b` outside quotes. Returns undefined
 * for anything the readonly fast path must not reason about: absolutes,
 * redirects, substitutions, backslashes, background `&`, newlines.
 */
function splitReadonlyCompound(command: string): string[] | undefined {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let index = 0;
  while (index < command.length) {
    const char = command[index]!;
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      index += 1;
      continue;
    }
    if (char === '$' || char === '`' || char === '<' || char === '>' || char === '\\') {
      return undefined;
    }
    if (char === '&') {
      if (command[index + 1] === '&') {
        parts.push(current);
        current = '';
        index += 2;
        continue;
      }
      return undefined;
    }
    if (char === '|') {
      parts.push(current);
      current = '';
      index += command[index + 1] === '|' ? 2 : 1;
      continue;
    }
    if (char === ';' || char === '\n') {
      if (char === '\n') return undefined;
      parts.push(current);
      current = '';
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  if (quote) return undefined;
  parts.push(current);
  const trimmed = parts.map((part) => part.trim()).filter(Boolean);
  return trimmed.length > 1 ? trimmed : undefined;
}

export function isReadonlyExecCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  if (isCommandDangerous(command).blocked) return false;
  // iex / -EncodedCommand / nested pwsh -c hide their writes. Same as python -c:
  // not a readonly command, so the approval layer has to confirm them.
  if (shellCommandHasOpaqueWrite(command)) return false;
  // O152: `rg --pre`, `git -c`, `GIT_EXTERNAL_DIFF=… git diff`, find -exec, …
  // run a program the model chose. Never treat them as readonly (that would
  // skip the protected-path gate entirely).
  if (commandHasExecCapableRead(command)) return false;
  // `ls -l x && cat x` / `git status | head` are read-only as a whole. Manual
  // mode used to prompt for the whole compound line because the tokenizer
  // rejects operators; parse the pipeline/chain and require every segment.
  const compound = splitReadonlyCompound(command);
  if (compound) return compound.every((part) => isReadonlyExecCommand(part));
  const tokens = tokenizeReadonlyShellCommand(command);
  if (!tokens) return false;
  const commandName = tokens[0];
  if (!commandName || commandName.includes('/') || commandName.includes('\\')) return false;
  if (hasUnsafePathArgument(tokens.slice(1))) return false;

  if (commandName === 'git') return isReadonlyGit(tokens);
  if (commandName === 'tail') return isReadonlyTail(tokens);
  if (commandName === 'sed') return isReadonlySed(tokens);
  if (commandName === 'find') return isReadonlyFind(tokens);

  return new Set([
    'pwd',
    'ls',
    'tree',
    'cat',
    'head',
    'wc',
    'stat',
    'file',
    'du',
    'rg',
    'grep',
  ]).has(commandName);
}
