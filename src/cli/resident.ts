import { once } from 'node:events';
import { isSlashCommandInput } from './commands/custom-commands.js';
import { ExitCode, exitCodeForError } from './exit-codes.js';

function parsePrompt(line: Buffer): string | undefined {
  try {
    const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    if (
      input &&
      typeof input === 'object' &&
      'prompt' in input &&
      Object.keys(input).length === 1 &&
      typeof input.prompt === 'string' &&
      input.prompt.trim() &&
      !isSlashCommandInput(input.prompt.trim())
    )
      return input.prompt;
  } catch {
    // Malformed JSON or UTF-8. Never echo an untrusted frame to stderr.
  }
  return undefined;
}

/** One conversation. Pause stdin while running a turn and flushing its terminal event. */
export async function runResident(session_id: string, submit: (message: string) => Promise<void>) {
  let failed = Number(process.exitCode ?? 0);
  let request = 0;
  async function finish(prompt?: string) {
    process.exitCode = undefined;
    let code: number = ExitCode.USAGE;
    if (prompt) {
      try {
        await submit(prompt);
        code = Number(process.exitCode ?? 0);
      } catch (err) {
        code = exitCodeForError(err);
      }
    }
    failed ||= code;
    process.exitCode = failed;
    const end = { type: 'request_end', request_id: ++request, exit_code: code };
    if (!process.stdout.write(JSON.stringify(end) + '\n')) await once(process.stdout, 'drain');
  }

  process.stdout.write(JSON.stringify({ type: 'ready', session_id }) + '\n');
  // Keep a bounded byte buffer. Discard overflow until LF, never run a truncated prompt.
  const line = Buffer.allocUnsafe(10 * 1024 * 1024);
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf;
      if (size + end - start <= line.length) bytes.copy(line, size, start, end);
      size += end - start;
      if (lf < 0) break;
      await finish(size <= line.length ? parsePrompt(line.subarray(0, size)) : undefined);
      size = 0;
      start = end + 1;
    }
  }
  if (size) await finish();
}
