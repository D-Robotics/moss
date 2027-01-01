import { posix } from 'node:path';
import { tokenize } from '@rdk-moss/foundation/safety/shell-write-detect.js';
import { successfulReceipt, type RecordedCall } from './verification-evidence.js';

function bound(call: RecordedCall) {
  const r = call.receipt;
  return r &&
    r.target &&
    r.receiptId &&
    (!r.verification || r.verification === 'passed') &&
    (r.exitCode === undefined || r.exitCode === 0) &&
    r.runId &&
    r.sessionKey &&
    r.toolName === call.name &&
    r.toolCallId === call.id &&
    call.outcome === 'ok' &&
    !call.isError &&
    !r.backgroundId &&
    !r.mutationOutcome &&
    !r.denial &&
    r.dispatched &&
    r.status === 'succeeded'
    ? r
    : undefined;
}

/** A download also inspects a prior write only when the adapter observed
 * the same bytes at the same path on the same device in a later turn. */
export function verifiedDownload(call: RecordedCall, change?: RecordedCall) {
  const r = bound(call);
  if (
    call.name !== 'device_file_download_to_local' ||
    !r?.mutating ||
    r.changes?.length !== 1 ||
    !successfulReceipt(r)
  )
    return false;
  const [file] = r.changes;
  return (
    file.kind === 'device_download' &&
    !!file.path &&
    file.path === call.input.remotePath &&
    /^sha256:[a-f0-9]{64}:[1-9]\d{0,14}$/.test(file.afterVersion ?? '') &&
    (!change ||
      (sameDevice(change, call) &&
        confirmedDeviceWrite(change) === file.path &&
        change.receipt?.changes?.[0]?.afterVersion === file.afterVersion))
  );
}

export function sameDevice(a: RecordedCall, b: RecordedCall) {
  const start = bound(a);
  const end = bound(b);
  return (
    start &&
    end &&
    end.turn > start.turn &&
    start.target === end.target &&
    start.sessionKey === end.sessionKey &&
    start.runId === end.runId &&
    start.taskId === end.taskId &&
    start.taskRevision === end.taskRevision
  );
}

/** A delivered foreground command is enough to report its exit status,
 * but does not establish any separate verification metric. */
export function observedDeviceCommand(call: RecordedCall) {
  return (
    call.name === 'device_exec' &&
    bound(call)?.exitCode === 0 &&
    !call.input.run_in_background &&
    !call.input.background
  );
}

/** Only exact foreground invocations can inspect edited inputs. Shell words
 * come from the shared tokenizer. Never infer that a test suite passed. */
function compiledSources(command: string) {
  const { tokens, balanced } = tokenize(command);
  if (!balanced || !tokens.length) return;
  const commands: string[][] = [[]];
  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'word') {
      if (!token.text || /[$*?{}[\]`\\\n]/.test(token.text)) return;
      commands.at(-1)!.push(token.text);
    } else if (token.text === '&&' && commands.at(-1)!.length && commands.length < 3) {
      commands.push([]);
    } else if (
      token.text === '<' &&
      index === tokens.length - 2 &&
      commands.at(-1)!.length === 1 &&
      tokens[index + 1]?.kind === 'word'
    ) {
      // A final stdin redirect does not change the executable's exit code.
      break;
    } else return;
  }
  let root: string | undefined;
  if (commands[0]?.[0] === 'cd') {
    const cd = commands.shift()!;
    root = cd[1];
    if (cd.length !== 2 || !root?.startsWith('/') || root.split('/').includes('..')) return;
  }
  const [build, run] = commands;
  if (!build?.length || commands.length > 2) return;
  const [program, ...args] = build;
  const resolve = (file: string) => {
    if (file.startsWith('-') || file.split('/').includes('..')) return;
    if (file.startsWith('/')) return posix.normalize(file);
    return root ? posix.join(root, file) : undefined;
  };
  const sources = new Set<string>();
  const python = /^(?:\/usr\/bin\/)?python3(?:\.\d+)?$/.test(program!);
  if (python) {
    if (args[0] === '-B') args.shift();
    if (args.shift() !== '-m' || args.shift() !== 'py_compile' || run) return;
  } else if (!/^(?:\/usr\/bin\/)?(?:g\+\+|gcc|clang\+\+|clang|c\+\+|cc)$/.test(program!)) return;
  let output: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!python && arg === '-o') {
      if (output || !args[i + 1]) return;
      output = resolve(args[++i]!);
      if (!output) return;
      continue;
    }
    if (
      !python &&
      /^-(?:std=(?:gnu|c)(?:\+\+)?\d+|W(?:all|extra|error)|O[0-3sg]|g|pedantic)$/.test(arg)
    )
      continue;
    const file = resolve(arg);
    if (!file || !(python ? file.endsWith('.py') : /\.(?:cpp|cc|cxx|c|C)$/.test(file))) return;
    sources.add(file);
  }
  if (!python && (!output || sources.has(output))) return;
  if (run && (run.length !== 1 || !run[0]?.includes('/') || resolve(run[0]) !== output)) return;
  return sources;
}

/** The device adapter records the version it read back after this exact write. */
export function confirmedDeviceWrite(change: RecordedCall) {
  const r = bound(change);
  const files = r?.changes;
  return change.name === 'device_file_write' &&
    r?.mutating &&
    files?.length === 1 &&
    files[0].kind === 'device_write' &&
    files[0].path === change.input.path &&
    /^sha256:[a-f0-9]{64}:(?:0|[1-9]\d{0,14})$/.test(files[0].afterVersion ?? '')
    ? files[0].path
    : undefined;
}

export function compiledDeviceEdits(changes: readonly RecordedCall[], check: RecordedCall) {
  if (
    !changes.length ||
    check.name !== 'device_exec' ||
    !successfulReceipt(check.receipt) ||
    check.receipt?.exitCode !== 0 ||
    check.input.run_in_background ||
    check.input.background ||
    check.receipt?.changes?.length
  )
    return false;
  const sources = compiledSources(String(check.input.command).trim());
  return (
    !!sources &&
    changes.every((change) => {
      const file = confirmedDeviceWrite(change);
      return !!file && sameDevice(change, check) && sources.has(file);
    })
  );
}
