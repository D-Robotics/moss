import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { sanitizeSecrets } from '@rdk-moss/foundation/safety/secret-sanitizer.js';
import { shellQuote } from './workspace-sync.js';
export type RemoteJobRequest =
  | { jobId: string; action: 'start'; command: string; cwd: string; timeoutMs: number }
  | { jobId: string; action: 'read' | 'cancel' | 'forget' };

export type RemoteJobReceipt = {
  jobId: string;
  status: 'running' | 'succeeded' | 'failed' | 'timeout' | 'cancelled' | 'unknown';
  exitCode: number | null;
  output: string;
  /** Absent on legacy receipts and before output capture starts. */
  outputTruncated?: boolean;
};

// The detached owner holds an advisory lock until the final atomic rename.
// Pollers can request cancellation but only the child's parent signals its group.
const remoteJob = String.raw`
import fcntl, hashlib, json, os, re, select, signal, stat, subprocess, sys, tempfile, time
job, action, *args = json.loads(sys.argv[1])
folder = '/tmp/.moss-job-' + job
os.umask(0o077)
def result(status='unknown', code=None, output=''):
    return dict(jobId=job, status=status, exitCode=code, output=output)
def reply(value):
    print(json.dumps(value))
    sys.exit()
def private(fd):
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or info.st_mode & 0o077:
        sys.exit(73)
    return info
launch = False
if action == 'start':
    identity = hashlib.sha256(json.dumps(args).encode()).hexdigest()
    if os.path.realpath(args[0]) != args[0] or not os.path.isdir(args[0]):
        sys.exit(73)
    try:
        os.mkdir(folder, 0o700)
        launch = True
    except FileExistsError:
        pass
try:
    lock = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW)
except FileNotFoundError:
    reply(result())
private(lock)
os.fchdir(lock)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    busy = False
except BlockingIOError:
    busy = True
if not launch:
    try:
        with os.fdopen(os.open('result', os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)) as f:
            if not stat.S_ISREG(private(f.fileno()).st_mode):
                sys.exit(73)
            current = json.loads(f.read(110000))
    except FileNotFoundError:
        reply(result())
    if current.get('jobId') != job or (action == 'start' and current.get('identity') != identity):
        sys.exit(73)
    if current.get('status') == 'running':
        if not busy:
            reply(result())
        if action == 'cancel':
            os.close(os.open('cancel', os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600))
    elif action == 'forget' and not busy:
        for item in ['cancel', 'result']:
            try:
                os.unlink(item)
            except FileNotFoundError:
                pass
        os.rmdir(folder)
    reply(current)
if busy:
    reply(result())
cwd, command, timeout = args
def write(record):
    record['identity'] = identity
    fd, tmp = tempfile.mkstemp(dir='.')
    with os.fdopen(fd, 'w') as f:
        json.dump(record, f)
    os.replace(tmp, 'result')
write(result('running'))
signal.signal(signal.SIGHUP, signal.SIG_IGN)
if os.fork():
    reply(result('running'))
os.setsid()
dev = os.open(os.devnull, os.O_RDWR)
for fd in [0, 1, 2]:
    os.dup2(dev, fd)
signal.signal(signal.SIGHUP, signal.SIG_DFL)
child = subprocess.Popen(['/bin/sh', '-c', command], cwd=cwd,
                         start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
deadline = time.monotonic() + timeout/1000
out, last, pipe = b'', time.monotonic(), child.stdout.fileno()
pending, oversized, key, truncated = b'', False, False, False
secret = re.compile(br'(?i)(password|token|api[_-]?key|cookie|authorization|bearer|secret|sk-[a-z0-9_-]{8,})')
def append(data, final=False):
    global out, pending, oversized, key, truncated
    lines = (pending + data).split(b'\n')
    pending = b'' if final else lines.pop()
    clean = bytearray()
    for line in lines:
        key = key or (b'-----BEGIN' in line and b'PRIVATE KEY' in line)
        oversized = oversized or len(line) > 16384
        if oversized:
            truncated = True
        if key or oversized or secret.search(line):
            clean.extend(b'[REDACTED]')
        else:
            clean.extend(line)
        if b'-----END' in line and b'PRIVATE KEY' in line:
            key = False
        clean.extend(b'\n')
        oversized = False
    if len(pending) > 16384:
        oversized = True
        pending = pending[-100:]
    if final:
        clean.pop()
    if len(out) + len(clean) > 16384:
        truncated = True
    out = (out + clean)[-16384:]
def record(status, code=None):
    row = result(status, code, out.decode('utf8', errors='replace'))
    row['outputTruncated'] = truncated or (status != 'running' and pipe is not None)
    write(row)
def drain(delay):
    global pipe
    if pipe is None:
        time.sleep(delay)
        return False
    if not select.select([pipe], [], [], delay)[0]:
        return False
    data = os.read(pipe, 65536)
    if not data:
        pipe = None
        return False
    append(data)
    return True
reason = None
while child.poll() is None:
    if os.path.exists('cancel') or time.monotonic() > deadline:
        reason = 'timeout' if time.monotonic() > deadline else 'cancelled'
        for sig in [signal.SIGTERM, signal.SIGKILL]:
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                break
            except PermissionError:
                if child.poll() is None:
                    raise
                break
            if sig == signal.SIGTERM:
                time.sleep(0.35)
        child.wait()
        break
    if drain(0.25) and time.monotonic() - last > 1:
        record('running')
        last = time.monotonic()
for _ in range(32):
    if not drain(0):
        break
code = child.returncode
append(b'', final=True)
record(reason or ('failed' if code else 'succeeded'), None if reason else code if code >= 0 else 128-code)
`;
const jobPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function invalidJob(cause?: unknown) {
  return new MossError({
    code: ErrorCode.TOOL_EXECUTION_FAILED,
    message: 'Invalid or mismatched remote job receipt.',
    cause,
  });
}
export function buildRemoteJobCommand(request: RemoteJobRequest): string {
  if (
    typeof request?.jobId !== 'string' ||
    !jobPattern.test(request.jobId) ||
    !['start', 'read', 'cancel', 'forget'].includes(request.action)
  )
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Invalid remote job request.',
    });
  const { jobId, action } = request;
  const args: (string | number)[] = [jobId, action];
  if (request.action === 'start') {
    const { command, cwd, timeoutMs } = request;
    if (
      typeof command !== 'string' ||
      !command.trim() ||
      command.includes('\0') ||
      typeof cwd !== 'string' ||
      !cwd.startsWith('/') ||
      cwd.includes('\0') ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 86_400_000
    )
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: 'Invalid remote command, directory, or timeout.',
      });
    args.push(cwd, command, timeoutMs);
  }
  return 'python3 -I -c ' + shellQuote(remoteJob) + ' ' + shellQuote(JSON.stringify(args));
}
export function decodeRemoteJobReceipt(stdout: string, jobId: string): RemoteJobReceipt {
  let receipt: RemoteJobReceipt;
  try {
    receipt = JSON.parse(stdout) as RemoteJobReceipt;
  } catch (cause) {
    throw invalidJob(cause);
  }
  if (
    typeof jobId !== 'string' ||
    !jobPattern.test(jobId) ||
    receipt?.jobId !== jobId ||
    typeof receipt.output !== 'string' ||
    receipt.output.length > 32768 ||
    (receipt.outputTruncated !== undefined && typeof receipt.outputTruncated !== 'boolean') ||
    !['running', 'succeeded', 'failed', 'timeout', 'cancelled', 'unknown'].includes(receipt.status)
  )
    throw invalidJob();
  const { status, exitCode, output } = receipt;
  const valid =
    status === 'succeeded'
      ? exitCode === 0
      : status === 'failed'
        ? exitCode !== null && Number.isInteger(exitCode) && exitCode > 0 && exitCode < 256
        : exitCode === null;
  if (!valid) throw invalidJob();
  const { outputTruncated } = receipt;
  return {
    jobId,
    status,
    output: sanitizeSecrets(output),
    exitCode,
    ...(outputTruncated !== undefined && { outputTruncated }),
  };
}
