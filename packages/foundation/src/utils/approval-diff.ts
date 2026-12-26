const MAX_DIFF_INPUT_LINES = 400;

/**
 * Compute a unified-diff-style output for files being edited/written.
 * Uses longest-common-subsequence (LCS) for compact diff generation.
 *
 * Returns null if:
 * - the changed region exceeds MAX_DIFF_INPUT_LINES (400 lines)
 *   → Indicates file is too large for inline diff; caller will show summary instead
 *
 * Each diff line is prefixed with:
 * - '- ' for deleted lines
 * - '+ ' for added lines
 * - '  … (N unchanged lines)' for runs of unchanged context
 *
 * @param oldText - Previous file content
 * @param newText - New file content
 * @returns Diff lines formatted for approval display, or null if inputs too large
 */
export function diffLinesForApproval(oldText: string, newText: string): string[] | null {
  let a = oldText.split('\n');
  let b = newText.split('\n');
  let prefix = 0;
  let suffix = 0;
  if (a.length > MAX_DIFF_INPUT_LINES || b.length > MAX_DIFF_INPUT_LINES) {
    const common = Math.min(a.length, b.length);
    while (prefix < common && a[prefix] === b[prefix]) prefix++;
    while (suffix < common - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
      suffix++;
    if (Math.max(a.length, b.length) - prefix - suffix > MAX_DIFF_INPUT_LINES) return null;
    a = a.slice(prefix, a.length - suffix);
    b = b.slice(prefix, b.length - suffix);
  }
  const n = a.length;
  const m = b.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  let contextRun = prefix;
  const pushContextEllipsis = () => {
    if (contextRun > 0) {
      out.push(`  … (${contextRun} unchanged line${contextRun === 1 ? '' : 's'})`);
      contextRun = 0;
    }
  };
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      contextRun += 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushContextEllipsis();
      out.push(`- ${a[i]}`);
      i += 1;
    } else {
      pushContextEllipsis();
      out.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  pushContextEllipsis();
  while (i < n) out.push(`- ${a[i++]}`);
  while (j < m) out.push(`+ ${b[j++]}`);
  contextRun = suffix;
  pushContextEllipsis();
  return out;
}
