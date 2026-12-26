/** CLI failure reporting shared by command dispatch and agent sessions. */

import { errorMessage } from '@rdk-moss/foundation/errors.js';

import { WorkspacePathPermissionError, mossLine } from './bootstrap.js';
import { CliConfigWriteError, CliConfigFileError } from './config.js';
import { ExitCode, exitCodeForError } from './exit-codes.js';

/** Last-resort CLI error reporting: one clean line per known class, then exit. */
export function handleFatal(err: unknown): void {
  if (err instanceof WorkspacePathPermissionError) {
    console.error(`[moss] ${errorMessage(err)}`);
    process.exit(ExitCode.CONFIG);
  }

  // Config file errors already carry a clean, actionable one-liner — show it
  // alone instead of a raw Node stack. A malformed/hand-edited config.json
  // (parse error → CliConfigFileError) is just as likely as a write failure,
  // so both get the same friendly treatment on every entry point.
  if (err instanceof CliConfigWriteError || err instanceof CliConfigFileError) {
    console.error(`[moss] ${err.message}`);
    process.exit(ExitCode.CONFIG);
  }

  const code = exitCodeForError(err);
  const message = errorMessage(err);

  // Provider-level errors: print a clean, actionable diagnostic — never claim
  // it's a bug. Auth failures, rate limits, network timeouts, and context
  // overflows are external conditions, not code defects.
  const fatal: ReadonlyArray<readonly [number, string, string]> = [
    [
      ExitCode.PROVIDER_AUTH,
      '[moss] Authentication failed: {message}',
      '[moss] Check your API key with `moss config show`, or re-run `moss setup`.',
    ],
    [
      ExitCode.RATE_LIMIT,
      '[moss] Rate limited: {message}',
      '[moss] Wait a moment and try again. Consider setting a lower model or reducing prompt size.',
    ],
    [
      ExitCode.PROVIDER_UPSTREAM,
      '[moss] Provider error: {message}',
      '[moss] The upstream API returned an error. Check your network, base URL, and model name.',
    ],
    [
      ExitCode.CONFIG,
      '[moss] Configuration error: {message}',
      '[moss] Run `moss config show` to inspect settings, or `moss setup` to reconfigure.',
    ],
    [
      ExitCode.SESSION,
      '[moss] Session error: {message}',
      '[moss] List saved sessions with `moss sessions`, or start a new one with `moss`.',
    ],
  ];
  for (const [exit, head, tail] of fatal) {
    if (code !== exit) continue;
    console.error(mossLine(head, { message }));
    console.error(mossLine(tail));
    process.exit(code);
  }

  // User aborted: they hit Ctrl+C or cancelled — not a bug.
  if (code === ExitCode.USER_ABORTED) {
    console.error(
      mossLine('[moss] Cancelled: {message}', {
        message: message || mossLine('operation was interrupted'),
      })
    );
    process.exit(code);
  }

  // For unexpected / internal errors, show the bug-report notice.
  console.error(`[moss] ${message}`);
  console.error('');
  console.error(mossLine('This looks like a bug. Please help us fix it:'));
  console.error(mossLine('  1. Run `moss doctor` to check your environment'));
  console.error(
    mossLine(
      '  2. If the problem persists, report it to the Moss maintainers with the details below.'
    )
  );
  if (err instanceof Error && err.stack) {
    console.error('');
    console.error(mossLine('Technical details (for bug reports):'));
    console.error(err.stack);
  }
  process.exit(code);
}
