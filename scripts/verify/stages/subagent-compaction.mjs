/**
 * Sub-agent compaction.
 *
 * A child loop used to receive `prepareCompaction: async () => ({})`, so a long
 * child grew until the provider rejected the request. This stage proves two
 * things against the built code: the child compaction policy produces a summary
 * message over its own transcript, and a real child run over a small window
 * actually asks the same stream function for a summary.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SUMMARY_HEADINGS = [
  '历史脉络',
  '主要目标',
  '关键决策与约束',
  '已完成的工作',
  '当前进行中',
  '待办事项',
  '设备与环境状态',
  '关键文件与路径',
  '错误与问题',
  '后续工作所需上下文',
];

const SUMMARY_TEXT = SUMMARY_HEADINGS.map((title, index) => `## ${index}. ${title}\n（无）`).join(
  '\n\n'
);

function assistantText(text) {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'test',
    provider: 'test',
    model: 'test-model',
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function assistantToolCall(id, name, args) {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: args }],
    api: 'test',
    provider: 'test',
    model: 'test-model',
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

/** An AssistantMessageEventStream the loop can iterate and await. */
function streamOf(events, final) {
  const iterable = (async function* () {
    for (const event of events) yield event;
  })();
  iterable.result = async () => final;
  return iterable;
}

export const stage = {
  name: 'subagent-compaction',
  requires: ['build'],
  description: 'a child run compacts its own transcript through the same summarizer as the parent',
  async run(context) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-child-compact-'));
    const workspace = path.join(tempRoot, 'workspace');
    try {
      fs.mkdirSync(workspace, { recursive: true });
      const root = context.root;
      const { compactChildHistory } = await import(
        pathToFileURL(path.join(root, 'packages/core/dist/subagent/child-compaction.js')).href
      );
      const { createSubAgentRunner } = await import(
        pathToFileURL(path.join(root, 'packages/core/dist/subagent/subagent-runner.js')).href
      );
      const failures = [];
      const check = (condition, message) => {
        if (!condition) failures.push(message);
      };

      // Part 1: the policy over a transcript that is over the window.
      const history = [];
      for (let index = 0; index < 24; index++) {
        history.push({
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: `${index} `.repeat(400),
          timestamp: index,
        });
      }
      const policy = await compactChildHistory({
        messages: history,
        summarize: async () => SUMMARY_TEXT,
        contextWindowTokens: 4_000,
        systemPrompt: 'child system prompt',
      });
      check(Boolean(policy.summary), 'the child policy returned no summary');
      const summaryContent =
        typeof policy.summaryMessage?.content === 'string'
          ? policy.summaryMessage.content
          : JSON.stringify(policy.summaryMessage?.content ?? '');
      check(
        summaryContent.includes('## 0.') || summaryContent.includes('历史脉络'),
        `the summary message does not carry the checkpoint: ${summaryContent.slice(0, 120)}`
      );

      const belowThreshold = await compactChildHistory({
        messages: history.slice(0, 2),
        summarize: async () => SUMMARY_TEXT,
        contextWindowTokens: 200_000,
        systemPrompt: 'child system prompt',
      });
      check(belowThreshold.summary === undefined, 'a short child transcript was compacted anyway');

      // Part 2: a real child run over a tiny window asks for a summary.
      for (const [pinned, selected, expected] of [
        [true, undefined, [1024, 1024]],
        [false, undefined, [1024, 2048]],
        [false, 'other', [1536, 1536]],
        [true, 'other', [1024, 1024]],
      ]) {
        const caps = [];
        const run = createSubAgentRunner({
          parentTools: [],
          workspaceDir: workspace,
          systemPrompt: 'Complete one explanation.',
          modelDef: { api: 'test', provider: 'test', id: 'default', name: 'default' },
          contextTokens: 16000,
          maxOutputTokens: 1024,
          outputTokensPinned: pinned,
          maxOutputTokensCeiling: 2048,
          modelMaxOutputTokens: { other: 1536 },
          streamFn(model, _context, options) {
            check(model.id === (selected ?? 'default'), 'child used the wrong model');
            caps.push(options.maxTokens);
            const text = caps.length === 1 ? 'Partial' : ' result.';
            return streamOf([{ type: 'text_delta', delta: text }], {
              ...assistantText(text),
              stopReason: caps.length === 1 ? 'length' : 'stop',
            });
          },
        });
        await run(
          {
            runId: 'cap-' + pinned + selected,
            parentRunId: 'parent',
            scope: 'full',
            task: 'Explain the entry.',
            model: selected,
          },
          new AbortController().signal
        );
        check(
          JSON.stringify(caps) === JSON.stringify(expected),
          'child limits ' + JSON.stringify({ pinned, selected, caps, expected })
        );
      }
      let summaryCalls = 0;
      let turnCalls = 0;
      const streamFn = (_model, streamContext, _options) => {
        const systemPrompt =
          typeof streamContext.systemPrompt === 'string' ? streamContext.systemPrompt : '';
        if (systemPrompt.includes('上下文摘要助手')) {
          check(
            _options.maxTokens > 0 && _options.maxTokens <= 256,
            'summary exceeded pinned output'
          );
          summaryCalls += 1;
          return streamOf(
            [{ type: 'text_delta', delta: SUMMARY_TEXT }],
            assistantText(SUMMARY_TEXT)
          );
        }
        turnCalls += 1;
        if (turnCalls <= 3) {
          const id = `call-${turnCalls}`;
          return streamOf(
            [
              {
                type: 'toolcall_end',
                toolCall: { id, name: 'read_file', arguments: { path: 'big' } },
              },
            ],
            assistantToolCall(id, 'read_file', { path: 'big' })
          );
        }
        return streamOf([{ type: 'text_delta', delta: 'done' }], assistantText('done'));
      };
      const runner = createSubAgentRunner({
        parentTools: [
          {
            name: 'read_file',
            description: 'read a file',
            inputSchema: { type: 'object', properties: {} },
            metadata: { sideEffectClass: 'readonly' },
            execute: async () => 'x'.repeat(60_000),
          },
        ],
        streamFn,
        modelDef: { api: 'test', provider: 'test', id: 'test-model', name: 'test-model' },
        systemPrompt: 'You are a child agent.',
        maxOutputTokens: 256,
        outputTokensPinned: true,
        contextTokens: 8_000,
        workspaceDir: workspace,
      });
      const result = await runner(
        {
          runId: 'child-compaction-stage',
          parentRunId: 'parent',
          scope: 'full',
          task: 'read the big file until you are sure',
        },
        new AbortController().signal
      );
      check(summaryCalls > 0, 'the child run never asked for a summary');
      check(result.success === true, `the child run failed: ${result.error ?? 'unknown'}`);
      const start = turnCalls;
      const plain = await runner(
        {
          runId: 'child-plain',
          parentRunId: 'parent',
          scope: 'full',
          writePaths: ['src/parser.ts'],
          task: 'SUBTASK_CONTRACT v1\nVERDICT: PASS|FAIL|PARTIAL',
        },
        new AbortController().signal
      );
      check(plain.success && plain.summary === 'done', 'plain child response was discarded');
      check(turnCalls === start + 1, 'a report heading triggered another generation');
      check(
        plain.messages[0].content.includes('src/parser.ts'),
        'child did not receive its write coordination paths'
      );
      for (const [exit, report, accepted] of [
        [0, 'passed', true],
        [0, undefined, false],
        [0, 'failed', false],
        [1, 'failed', false],
        [undefined, undefined, false],
      ]) {
        let requests = 0;
        const verify = createSubAgentRunner({
          parentTools: [
            {
              name: 'exec',
              description: 'Check the fixture',
              inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
              metadata: { sideEffectClass: 'readonly' },
              async execute(_, ctx) {
                ctx.reportProcessExit(exit, false);
                if (report) ctx.reportVerification(undefined, report);
                return 'fixture result';
              },
            },
          ],
          streamFn() {
            if (++requests === 1 && exit !== undefined) {
              const input = { command: 'npm test' };
              return streamOf(
                [
                  {
                    type: 'toolcall_end',
                    toolCall: { id: 'check', name: 'exec', arguments: input },
                  },
                ],
                assistantToolCall('check', 'exec', input)
              );
            }
            const summary = exit === 0 ? '检查已结束。' : 'VERDICT: PASS';
            return streamOf([{ type: 'text_delta', delta: summary }], assistantText(summary));
          },
          modelDef: { api: 'test', provider: 'test', id: 'test-model', name: 'test-model' },
          systemPrompt: 'Inspect the fixture.',
          maxOutputTokens: 256,
          contextTokens: 8000,
          workspaceDir: workspace,
        });
        const verified = await verify(
          {
            runId: 'verify-' + exit + '-' + report,
            parentRunId: 'parent',
            scope: 'verify',
            task: 'Check the fixture',
          },
          new AbortController().signal
        );
        check(
          verified.success === accepted,
          'wrong verification for exit ' + exit + ', report ' + report + ': ' + verified.error
        );
        check(requests === (exit === undefined ? 1 : 2), 'unexpected extra verifier generation');
      }

      if (failures.length > 0) return { ok: false, detail: failures.join('; ') };
      console.log(
        `[subagent-compaction] policy ${policy.summaryMessage ? 'ok' : 'missing'}; child run turns=${result.turns} summaryCalls=${summaryCalls}`
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
};
