import { detectShellWriteTargets } from '@rdk-moss/foundation/safety/shell-write-detect.js';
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

/** The adapter hashed the actual readback. This verifies the transfer only.
 * It must neither consume nor discharge an outstanding edit or failed test. */
export function verifiedDownload(call: RecordedCall) {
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
    /^sha256:[a-f0-9]{64}:[1-9]\d{0,14}$/.test(file.afterVersion ?? '')
  );
}

function sameDevice(a: RecordedCall, b: RecordedCall) {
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

/** A later measured device observation can inspect a diagnostic operation.
 * Never classify user files by their suffix alone, nor trust an effect declaration.
 * No observation here supplies a passing test or a successful background exit. */
export function inspectedDeviceOperation(change: RecordedCall, later: readonly RecordedCall[]) {
  const cmd = change.input.command;
  if (
    change.name !== 'device_exec' ||
    typeof cmd !== 'string' ||
    !bound(change) ||
    change.receipt?.changes?.length
  )
    return false;
  const { targets, unresolved, uncertain } = detectShellWriteTargets(cmd, process.cwd());
  if (!targets.length || unresolved?.length || /[$][({]|[<][<]|[\x60]/.test(cmd)) return false;
  const observations = later.filter((c) => sameDevice(change, c) && successfulReceipt(c.receipt));
  const checks = observations.filter((c) => c.name === 'device_exec');
  const segments = cmd
    .split(/(?:&&|[;\n|])/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (targets.every((p) => /^\/var\/log\/[\w.-]+$/.test(p))) {
    // A fresh disk reading and a listing of the actual files are both required.
    return (
      !uncertain &&
      successfulReceipt(change.receipt) &&
      segments.every((s) =>
        /^(?:truncate -s 0 |journalctl |apt-get clean\b|tail |echo |sync$|df |du )/.test(s)
      ) &&
      targets.every((p) =>
        segments.some((s) => s.startsWith('truncate -s 0 ') && s.split(/\s+/).includes(p))
      ) &&
      checks.some(
        (c) =>
          /^df(?: -[hkPm]+)? \/$/.test(String(c.input.command).trim()) &&
          /\d+%\s+\/\s*$/m.test(c.resultText)
      ) &&
      checks.some(
        (c) =>
          /^ls\s/.test(String(c.input.command)) &&
          targets.every(
            (p) =>
              String(c.input.command)
                .split(/[\s;]+/)
                .includes(p) && c.resultText.includes(p)
          )
      )
    );
  }
  if (!targets.every((p) => /^\/tmp\/[\w.-]+$/.test(p))) return false;
  if (targets.length === 1 && targets[0]?.endsWith('.log')) {
    const log = targets[0];
    // The launcher can return before the process is running. An unrelated
    // screenshot is insufficient. Require a later check of this log and process.
    const launch = segments.find((s) => /^(?:\w+=\S+ )*nohup /.test(s));
    const program = launch?.match(/\bpython3(?:\.\d+)?\s+(?:-u\s+)?([\w./-]+\.py)\b/)?.[1];
    return (
      !!program &&
      !!launch?.includes('> ' + log + ' ') &&
      segments.every(
        (s) => s === launch || /^(?:cd |pkill -f |echo |sleep |tail |ps |ss |grep |head )/.test(s)
      ) &&
      checks.some(
        (c) =>
          String(c.input.command)
            .split(/[\s;]+/)
            .includes(log) &&
          /\b(?:tail|head)\s/.test(String(c.input.command)) &&
          /\bps\s/.test(String(c.input.command)) &&
          c.resultText.includes(program) &&
          /\bpython3/.test(c.resultText)
      )
    );
  }
  if (uncertain || !segments.every((s) => /^(?:curl |ls |file |head |xxd$|echo\b|grep )/.test(s)))
    return false;
  return targets.every((p) => {
    if (
      !segments.some((s) => {
        const args = s.split(/\s+/);
        return args[0] === 'curl' && ['-o', '--output'].includes(args[args.indexOf(p) - 1] ?? '');
      })
    )
      return false;
    if (/\.bin$/.test(p)) {
      return checks.some(
        (c) =>
          String(c.input.command)
            .split(/[\s;]+/)
            .includes(p) &&
          /\bgrep /.test(String(c.input.command)) &&
          c.resultText.includes(p) &&
          /\bjpeg parts:\s*[1-9]\d*\b/i.test(c.resultText)
      );
    }
    return (
      /\.(?:jpe?g|png)$/.test(p) &&
      observations.some((c) => verifiedDownload(c) && c.input.remotePath === p)
    );
  });
}

/** A direct compiler invocation can inspect multiple sources. A trailing run
 * must use that binary and preserve its status. Never infer a test verdict. */
function compiledSources(command: string) {
  const python = /^(?:\/usr\/bin\/)?python3(?:\.\d+)? +-m +py_compile +(\/[\w./-]+\.py)$/.exec(
    command
  );
  if (python) return new Set([python[1]!]);

  const [cd, build, run, extra] = command.split(/[ \t]*&&[ \t]*/);
  const root = /^cd +(\/[\w./-]+)$/.exec(cd)?.[1];
  if (!root || !build || extra !== undefined) return;
  const [compiler, ...args] = build.split(/[ \t]+/);
  if (!/^(?:\/usr\/bin\/)?(?:g\+\+|gcc|clang\+\+|clang|c\+\+|cc)$/.test(compiler)) return;
  const output = args.pop();
  if (!output || !/^[\w][\w.-]*$/.test(output) || args.pop() !== '-o') return;
  if (run !== undefined) {
    const launch = /^\.\/([\w.-]+)(?:[ \t]*<[ \t]*[\w.-]+)?$/.exec(run);
    if (launch?.[1] !== output) return;
  }
  const sources = new Set<string>();
  for (const arg of args) {
    if (/^-(?:std=(?:gnu|c)(?:\+\+)?\d+|W(?:all|extra|error)|O[0-3sg]|g|pedantic)$/.test(arg))
      continue;
    if (!/^\w[\w.-]*\.(?:cpp|cc|cxx|c|C)$/.test(arg) || arg === output) return;
    sources.add(root + '/' + arg);
  }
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
