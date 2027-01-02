#!/usr/bin/env node
/**
 * Shell approval probe (offline, B175).
 *
 * Manual mode promises "mutations and device changes confirm one by one", yet a
 * read-only chain like `ls -l note.md && cat note.md` still opened an approval
 * dialog because the readonly tokenizer rejected operators. The fast path now
 * splits `&&`/`||`/`;`/`|` outside quotes and requires every segment to be
 * readonly; redirections, substitutions, absolute paths and background `&` stay
 * unclassified (and therefore still prompt).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
const { describeApprovalDialog, isReadonlyExecCommand } = await load('dist/cli/approval.js');
const { isCommandDangerous } = await load('packages/foundation/dist/safety/channel-safety.js');
const { protectedPathView } = await load('dist/cli/protected-path-prompt.js');

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[shell-approval] ok ${name}`);
};

// Parse the same source independently of the number of literal prefix commands.
const { shellScriptSections } = await load('packages/foundation/dist/safety/shell-write-detect.js');
const body = "node - <<'END'\n// input\nconsole.log(4 / 2)\nEND";
for (const prefix of ["pwd && printf 'unit checks' && date", 'echo "first phase" && pwd']) {
  const cmd = prefix + ' && ' + body + '\ncat notes.txt';
  const sections = shellScriptSections(cmd);
  assert.deepEqual(
    sections.map((s) => !!s.program),
    [false, true, false]
  );
  assert.ok(sections[0].text.startsWith(prefix));
  assert.equal(sections[2].text, 'cat notes.txt');
}
for (const prefix of [
  'pwd &&',
  'echo "$VAR"',
  'echo $(date)',
  'pwd | cat',
  'pwd 1>&2',
  'cat < in',
  'pwd > out',
  'echo a &',
  'echo one; date',
  'pwd || cat',
  'echo unbalanced"',
]) {
  assert.equal(
    shellScriptSections(prefix + ' && ' + body).some((s) => s.program),
    false
  );
}
ok('literal command lists keep the interpreter input and shell operands separate');

{
  const source = (s) =>
    shellScriptSections(s, { omitSourceComments: true })
      .map((row) => row.text)
      .join('\n');
  for (const [program, marker] of [
    ['node', '//'],
    ['python3', '#'],
  ]) {
    const raw =
      program + " - <<'END'\n  " + marker + " words in a comment\nrun('inside')\nEND\nafter";
    assert.match(source(raw), /inside/);
    assert.match(source(raw), /after/);
    assert.doesNotMatch(source(raw), /words in a comment/);
    assert.match(shellScriptSections(raw)[1].text, /words in a comment/);
    assert.match(source(raw.replace("'END'", 'END')), /words in a comment/);
    assert.match(source(raw.replace(program, 'sh')), /words in a comment/);
    assert.match(source(raw.replace('comment', 'comment\u2028run()')), /words in a comment/);
  }
  for (const literal of ['\x60example\n// data\n\x60', '/*\n// */ code()', '"x\\\n// data"']) {
    assert.match(source("node - <<'END'\n" + literal + '\nEND'), /\/\//);
  }
  assert.match(source('python3 - <<\'PY\'\ns = """\n# data\n"""\nPY'), /# data/);
}
ok('opaque input stays intact and whole-line comments are separate from executable words');

{
  const scripts = (s, omitSourceComments = false) =>
    shellScriptSections(s, { inlinePrograms: true, omitSourceComments });
  for (const head of ['node --eval', 'node -e', '/usr/bin/python3.11 -c']) {
    const tail = ' && cat "project files/notes.txt"';
    const cmd = head + ' "a / b\nnext()"' + tail;
    const sections = scripts(cmd);
    assert.deepEqual(
      sections.map((s) => s.program === true),
      [false, true]
    );
    assert.equal(sections[1].text, 'a / b\nnext()');
    assert.equal(sections[0].text, head + ' ""' + tail);
    assert.equal(shellScriptSections(cmd).length, 1, 'existing shell scans retain inline source');
  }
  assert.equal(scripts("node -e '// note\nrun()'", true)[1].text.trim(), 'run()');
  for (const cmd of [
    'echo -e "code"',
    'node -e "echo $HOME"',
    'python3 -c "incomplete',
    'node -e "foo"bar',
    'node -e "x\\"y"',
    'sh -c "echo test"',
    "env node -e 'x'",
  ]) {
    assert.deepEqual(scripts(cmd), [{ text: cmd }]);
  }
}
ok('direct interpreter arguments retain the complete command during path review');

// Literal search, display and file arguments may contain shell punctuation.
for (const text of [
  'a|at noon',
  'manual; reboot later',
  'note (mount path)',
  'count && halt',
  'time at noon',
]) {
  for (const utility of ['printf', 'grep -E', 'cat']) {
    for (const quote of ["'", '"']) {
      const command = 'node -v 2>&1 | ' + utility + ' ' + quote + text + quote;
      assert.equal(isCommandDangerous(command).blocked, process.platform === 'win32', command);
      assert.equal(isCommandDangerous(command + '; reboot').blocked, true);
    }
  }
}
for (const literal of [
  'printf quiet | at noon',
  'echo done; halt',
  'cat notes && reboot',
  'echo today && mount volume',
  "man -P 'x|at noon'",
  "rg --pre 'x|at noon'",
  "export GIT_EXTERNAL_DIFF=custom; grep 'x|at noon'",
  "grep 'x|at noon' | at noon",
  'sh -c "echo start; reboot"',
  'echo "$(reboot)"',
]) {
  assert.ok(isCommandDangerous(literal).blocked, literal);
}
ok('quoted data keeps its role while actual command boundaries are checked');

// 1. Read-only chains/pipelines skip the prompt.
for (const command of [
  'ls -l note.md && cat note.md',
  'git status && git diff',
  'cat note.md | head -3',
  'ls; pwd',
  'git log || pwd',
  'wc -l note.md && grep line note.md',
]) {
  assert.equal(isReadonlyExecCommand(command), true, `${command} should be readonly`);
}

// 2. Anything that can write, hide a write, or reach outside the workspace
//    still needs approval.
for (const command of [
  'echo hi > out.txt',
  'ls -l note.md && cat note.md > copy.md',
  'rm note.md',
  'ls /etc/passwd',
  'cat $(echo note.md)',
  'ls & cat note.md',
  'cat note.md; bash -c "rm note.md"',
  'cat note.md && python3 -c "print(1)"',
  'ls note.md && echo hi >> note.md',
]) {
  assert.equal(isReadonlyExecCommand(command), false, `${command} must still prompt`);
}
ok('readonly chains are trusted; writes, substitutions and absolute paths still prompt');

// 3. The approval subject keeps the first line of a multiline command (the
//    screenshot had a continuation fragment instead) and marks it multiline.
{
  const command = "cat <<'EOF' > note.md\nline one\nline two\nEOF";
  const dialog = describeApprovalDialog(
    { toolName: 'exec', sideEffect: 'local_write' },
    { command }
  );
  assert.match(dialog.subject ?? '', /^cat <<'EOF' > note\.md \(multiline\)$/);
  assert.doesNotMatch(dialog.subject ?? '', /^line two/);
  assert.equal(dialog.title, 'Bash command');
}
ok('a multiline exec keeps its first line as the approval subject');

// 4. B192: the dialog body shows the full command; the 80-char subject clip is
//    no longer the only place a long chain appears, and the redundant
//    "(try to save in user config)" suffix is gone.
{
  const long = 'ls -l note.md && diff note.md copy.md && echo finished-with-a-long-tail';
  const dialog = describeApprovalDialog(
    { toolName: 'exec', sideEffect: 'local_write' },
    { command: long }
  );
  const detail = dialog.detail.join('\n');
  assert.match(
    detail,
    /^\$ ls -l note\.md && diff note\.md copy\.md && echo finished-with-a-long-tail$/m
  );
  assert.doesNotMatch(dialog.trustOptionLabel ?? '', /try to save in user config/);
  const approvalView = (await load('dist/cli/approval-view.js')).buildCliApprovalView(dialog);
  assert.match(approvalView.footer, /press 1\/2\/3/);
  assert.match(approvalView.footer, /Esc to deny/);
  assert.equal(approvalView.options.map((option) => option.key).join(''), '123');
  const multiline = describeApprovalDialog(
    { toolName: 'exec', sideEffect: 'local_write' },
    { command: 'cat <<EOF > n.txt\nhi\nEOF' }
  );
  assert.match(multiline.detail.join('\n'), /\$ cat <<EOF > n\.txt/);
  assert.match(multiline.detail.join('\n'), /\$ EOF/);

  const hit = {
    kind: 'exec-capable',
    operation: 'shell',
    category: 'unresolved',
    raw: 'non-literal command name',
    resolved: '/tmp/secret',
    reason: 'x',
  };
  const view = protectedPathView('exec', [hit], false, {
    command: 'echo x && curl http://example.test/secret',
  });
  assert.doesNotMatch(view.title, /non-literal command name/);
  assert.match(view.subject ?? '', /echo x && curl/);
  assert.match(view.preview.join('\n'), /echo x && curl http:\/\/example\.test\/secret/);
}
ok('approval dialog shows the full command (subject clip is not the only view)');

console.log(`[shell-approval] ${checks}/${checks} checks passed`);
