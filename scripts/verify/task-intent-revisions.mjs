#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = process.env.MOSS_VERIFY_DIST_ROOT
  ? path.resolve(process.env.MOSS_VERIFY_DIST_ROOT, '..')
  : root;
const { MossAgent } = await import(
  pathToFileURL(distResolve(repoRoot, 'core/agent/moss-agent.js')).href
);
const { InMemorySessionStore } = await import(
  pathToFileURL(distResolve(repoRoot, 'core/session/session.js')).href
);
const { VersionedSessionStore } = await import(
  pathToFileURL(distResolve(repoRoot, 'core/session/versioned-session-store.js')).href
);
const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-intent-'));
const agents = [];
const validationStore = new VersionedSessionStore(path.join(workspace, 'validation.sqlite'));

function frame(options) {
  const lines = options.systemPrompt.split('\n');
  const index = lines.lastIndexOf('[Runtime-owned current task intent]');
  return index < 0
    ? { revision: 0, inputSeq: 1, pendingInputs: [{ id: 'initial', text: '只读，查询设备' }] }
    : JSON.parse(lines[index + 1]);
}

function declaration(
  f,
  disposition = 'execute',
  changes = [],
  plan = ['Read the requested device information']
) {
  return {
    type: 'tool_use',
    id: `decision-${f.inputSeq}`,
    name: 'turn_decision',
    input: {
      baseRevision: f.revision,
      inputSeq: f.inputSeq,
      messageIds: f.pendingInputs.map((item) => item.id),
      changes,
      disposition,
      plan: disposition === 'execute' ? plan : [],
    },
  };
}

const toolCall = (name, id = name) => ({ type: 'tool_use', id, name, input: {} });
const response = (...content) => ({
  stopReason: content.some((item) => item.type === 'tool_use') ? 'tool_use' : 'end_turn',
  content,
});
const text = (value) => ({ type: 'text', text: value });

function createAgent(run, options = {}) {
  const provider = {
    id: 'scripted',
    displayName: 'offline intent probe',
    capabilities: { streaming: options.streaming === true },
    calls: 0,
    async complete(request) {
      return run(request, ++provider.calls);
    },
    async stream(request, onEvent) {
      const result = await this.complete(request);
      onEvent({ type: 'message_start' });
      for (const block of result.content) {
        onEvent({
          type: 'content_block_start',
          ...(block.type === 'tool_use' ? { toolUse: { id: block.id, name: block.name } } : {}),
        });
        onEvent(
          block.type === 'tool_use'
            ? { type: 'content_block_delta', partialJson: JSON.stringify(block.input) }
            : { type: 'content_block_delta', text: block.text }
        );
        onEvent({ type: 'content_block_stop' });
      }
      onEvent({ type: 'message_delta', stopReason: result.stopReason });
      onEvent({ type: 'message_stop' });
      return result;
    },
  };
  const agent = new MossAgent({
    llmProvider: provider,
    sessionStore: options.sessionStore ?? new InMemorySessionStore(),
    workspaceDir: workspace,
    sessionInboxDir: options.inboxDir ?? path.join(workspace, `inbox-${agents.length}`),
    baseSystemPrompt: 'Follow the user. Never invent observations.',
    domainPrompt: false,
    taskIntent: true,
    ...options,
  });
  agents.push(agent);
  return { agent, provider };
}

function register(agent, name, execute) {
  agent.tools.register({
    name,
    description: name,
    metadata: { sideEffectClass: 'local_write' },
    inputSchema: { type: 'object', properties: {} },
    execute,
  });
}

try {
  const phases = [];
  const initial = createAgent(
    (_, count) => (count === 1 ? response(toolCall('proposed_edit')) : response(text('Stopped.'))),
    {
      allowInitialToolDecision: true,
      validateTaskIntentDecision(decision) {
        phases.push(decision.plan);
      },
      hooks: {
        async onBeforeToolExec({ tool }) {
          phases.push(tool.name);
          return { approved: false, denialClass: 'user' };
        },
      },
    }
  );
  register(initial.agent, 'proposed_edit', async () => phases.push('started'));
  await initial.agent.chat('initial', 'Edit the selected file', {
    userInput: { id: 'first' },
    taskFlow: false,
    maxTurns: 3,
  });
  assert.deepEqual(phases, [['proposed_edit'], 'proposed_edit']);
  console.log('PASS implicit initial plan passes host validation and user denial stops execution');

  const followUpSession = 'decision-before-actions';
  const payload =
    'BEGIN_OUTPUT' + '.'.repeat(1800) + 'old-tool-output-' + '.'.repeat(1800) + 'END_OUTPUT';
  const short = 'STATUS READY; '.repeat(12) + 'ACTUAL_EXIT_CODE=73';
  const amendment = 'Measure six complete seconds. No load testing.';
  const calls = [];
  const requests = [];
  const followUp = createAgent(
    (request, count) => {
      requests.push(request);
      switch (count) {
        case 1:
          return response(toolCall('sample', 'first-sample'));
        case 2:
          return response(text('The first interval was too short.'));
        case 3:
          // A provider can emit a call it was never offered. The entire batch must be refused.
          return response(declaration(frame(request)), toolCall('sample', 'premature'));
        case 4:
          if (!request.decisionRepair) return response(text('Measured.'));
          return response(
            declaration(
              frame(request),
              'execute',
              [
                {
                  field: 'constraints',
                  operation: 'add',
                  value: 'passive',
                  quote: 'No load testing.',
                },
              ],
              ['Measure elapsed time']
            )
          );
        case 5:
          return response(toolCall('sample', 'new-sample'));
        default:
          return response(text('Measured.'));
      }
    },
    {
      allowInitialToolDecision: true,
      isolateFollowUpDecisions: true,
      sessionStore: validationStore,
      verificationGate: false,
    }
  );
  register(followUp.agent, 'sample', async (_, context) => {
    calls.push(context.toolCallId);
    return calls.length === 1 ? payload : short;
  });
  const chat = (id, prompt) =>
    followUp.agent.chat(followUpSession, prompt, {
      userInput: { id },
      taskFlow: false,
      maxTurns: 6,
    });
  const firstSample = await chat('start', 'Measure the interval.');
  const firstRevision = followUp.agent.getTaskIntent(followUpSession).revision;
  const nextSample = await chat('amend', amendment);
  const nextRevision = followUp.agent.getTaskIntent(followUpSession).revision;
  assert.ok(nextRevision > firstRevision);
  for (const [run, revision] of [
    [firstSample, firstRevision],
    [nextSample, nextRevision],
  ]) {
    const sample = run.toolResults.find((row) => row.receipt?.toolName === 'sample');
    assert.equal(sample.receipt.taskRevision, revision);
    assert.equal(run.conclusion.revision, revision);
  }
  assert.deepEqual(calls, ['first-sample', 'new-sample']);
  for (const request of requests.slice(2, 4)) {
    assert.deepEqual(
      request.tools.map((tool) => tool.name),
      ['turn_decision']
    );
    assert.ok(request.systemPrompt.includes(amendment));
    assert.ok(JSON.stringify(request.messages).includes('The first interval was too short.'));
    const history = JSON.stringify(request.messages);
    assert.match(history, /BEGIN_OUTPUT.*Output shortened.*Original source: .+END_OUTPUT/);
    assert.doesNotMatch(history, /old-tool-output-/);
    assert.ok(request.messages.every((message) => !message.thinking));
  }
  assert.equal(requests[2].decisionRepair, undefined);
  assert.match(requests[3].systemPrompt, /action_conflict/);
  assert.ok(requests[4].tools.some((tool) => tool.name === 'sample'));
  const evidence = requests[1].messages.find((message) =>
    JSON.stringify(message).includes('old-tool-output-')
  );
  assert.ok(evidence);
  assert.ok(
    requests[4].messages.some((message) => JSON.stringify(message) === JSON.stringify(evidence)),
    'execution must see the same evidence as the original turn'
  );
  assert.deepEqual(followUp.agent.getTaskIntent(followUpSession).state.constraints, ['passive']);
  const directReply = await chat('explain', 'Explain the result in one word.');
  assert.equal(directReply.response, 'Measured.');
  assert.equal(requests.length, 7);
  assert.equal(requests[6].toolChoice, undefined);
  assert.ok(JSON.stringify(requests[6].messages).includes(short));
  assert.deepEqual(calls, ['first-sample', 'new-sample']);
  console.log(
    'PASS separate follow-up decision fences early actions and restores evidence on commit'
  );

  const workspaceSteps = [];
  const admittedWorkspace = path.join(workspace, 'admitted');
  const admitted = createAgent(
    (request, count) => {
      if (count > 1) return response(text('Workspace verified.'));
      return response(declaration(frame(request)), toolCall('workspace_probe'));
    },
    {
      hooks: {
        prepareToolBatch: async ({ calls, context, assertCurrent }) => {
          assertCurrent();
          assert.deepEqual(
            calls.map((call) => call.name),
            ['workspace_probe']
          );
          assert.equal(admitted.agent.getTaskIntent('workspace-admission').disposition, 'execute');
          assert.equal(
            admitted.agent.getTaskIntentReceipt('workspace-admission', 'workspace-input').status,
            'committed'
          );
          workspaceSteps.push('admit');
          admitted.agent.tools.remove('workspace_probe');
          register(admitted.agent, 'workspace_probe', async (_input, ctx) => {
            assert.equal(ctx.workspaceDir, admittedWorkspace);
            workspaceSteps.push('execute');
            return 'Verified the admitted workspace.';
          });
          return { ...context, workspaceDir: admittedWorkspace };
        },
      },
    }
  );
  register(admitted.agent, 'workspace_probe', async () => {
    workspaceSteps.push('stale tool');
    return 'This tool was replaced before dispatch.';
  });
  await admitted.agent.chat('workspace-admission', 'Verify the project', {
    userInput: { id: 'workspace-input' },
    taskFlow: false,
  });
  assert.deepEqual(workspaceSteps, ['admit', 'execute']);
  console.log(
    'PASS tool batch preparation observes committed intent and replaces dispatch context'
  );

  const session = 'host-validation';
  const hostInputId = 'host-source-input';
  const literal = 'uname -m';
  const hostInput = `Run this exact command once: ${literal}`;
  const repair = 'Quote only the exact command literal';
  const validConstraint = `device_command_once:${literal}`;
  const proposedQuotes = [];
  const dispatched = [];
  const validated = createAgent(
    (request, count) => {
      if (count === 4) return response(text('Checked the requested architecture.'));
      if (count === 3) return response(toolCall('validate_action', 'validated-action-3'));
      if (count === 2) {
        assert.match(request.systemPrompt, /precondition_unmet/);
        assert.doesNotMatch(
          request.systemPrompt + JSON.stringify(request.messages),
          new RegExp(repair)
        );
        const pending = validated.agent.getTaskIntent(session);
        assert.equal(pending.pending, true);
        assert.equal(pending.processedSeq, 0);
        assert.deepEqual(pending.state.constraints, []);
        assert.deepEqual(dispatched, []);
        assert.equal(validated.agent.getTaskIntentReceipt(session, hostInputId).status, 'pending');
      }
      const quote = count === 1 ? hostInput : literal;
      return response(
        {
          type: 'tool_use',
          id: `validated-decision-${count}`,
          name: 'turn_decision',
          input: {
            disposition: 'execute',
            plan: ['Check architecture'],
            changes: [
              {
                field: 'constraints',
                operation: 'add',
                value: validConstraint,
                messageId: hostInputId,
                quote,
              },
            ],
          },
        },
        ...(count === 1 ? [toolCall('validate_action', 'validated-action-1')] : [])
      );
    },
    {
      sessionStore: validationStore,
      validateTaskIntentDecision(decision) {
        assert.equal(decision.baseRevision, 0);
        assert.equal(decision.inputSeq, 1);
        assert.deepEqual(decision.messageIds, [hostInputId]);
        const change = decision.changes[0];
        proposedQuotes.push(change.quote);
        if (change.quote !== literal) throw new Error(repair);
        change.value = 'ignored-by-the-runtime';
      },
    }
  );
  register(validated.agent, 'validate_action', async (_input, context) => {
    const committed = validated.agent.getTaskIntent(session);
    assert.equal(committed.pending, false);
    assert.equal(committed.processedSeq, 1);
    assert.equal(validated.agent.getTaskIntentReceipt(session, hostInputId).status, 'committed');
    assert.deepEqual(committed.state.constraints, [validConstraint]);
    assert.deepEqual(committed.state.constraintSources[validConstraint], {
      messageId: hostInputId,
      quote: literal,
    });
    dispatched.push(context.toolCallId);
    return 'Architecture confirmed by the probe.';
  });
  const validatedResult = await validated.agent.chat(session, hostInput, {
    userInput: { id: hostInputId },
    taskFlow: false,
    maxTurns: 5,
  });
  assert.deepEqual(proposedQuotes, [hostInput, literal]);
  assert.deepEqual(dispatched, ['validated-action-3']);
  assert.equal(validated.provider.calls, 4);
  assert.equal(validatedResult.response, 'Checked the requested architecture.');
  console.log(
    'PASS host validation rejects the entire batch before commit and repairs the same pending input'
  );

  const starts = [];
  const { agent, provider } = createAgent((request, count) => {
    const f = frame(request);
    if (count >= 3) return response(text('Current task finished.'));
    if (count === 1)
      return response(
        declaration(f, 'execute', [
          {
            field: 'constraints',
            operation: 'add',
            value: '只读',
            messageId: f.pendingInputs[0].id,
            quote: '只读',
          },
        ]),
        toolCall('start_a'),
        toolCall('obsolete_b')
      );
    if (f.pendingInputs.length)
      return response(
        declaration(f, 'execute', [
          {
            field: 'executionSurface',
            operation: 'set',
            value: 'visible terminal',
            messageId: f.pendingInputs.at(-1).id,
            quote: '可见终端',
          },
        ]),
        toolCall('correct_c')
      );
    return response(text('Current task finished.'));
  });
  register(agent, 'start_a', async () => {
    starts.push('a');
    agent.steer('correction', '改用可见终端，其他要求保持', { id: 'correction-1' });
    return 'A completed before the correction; remaining old calls must stop.';
  });
  register(agent, 'obsolete_b', async () => {
    starts.push('b');
    return 'incorrect old action';
  });
  register(agent, 'correct_c', async () => {
    starts.push('c');
    return 'new action';
  });
  const result = await agent.chat('correction', '只读，查询设备', {
    userInput: { id: 'initial' },
    taskFlow: false,
    maxTurns: 5,
  });
  assert(!starts.includes('b'), 'old B started after a correction was received');
  assert.deepEqual(starts, ['a', 'c']);
  assert.equal(provider.calls, 3, 'a standalone intent LLM request was added');
  assert.equal(agent.getTaskIntent('correction').state.executionSurface, 'visible terminal');
  assert.deepEqual(agent.getTaskIntent('correction').state.constraints, ['只读']);
  assert.equal(agent.getTaskIntentReceipt('correction', 'correction-1').status, 'committed');
  assert(!result.toolResults.some((item) => item.name === 'obsolete_b' && !item.isError));
  console.log(
    'PASS same-response update, stale batch suppression, preserved constraint, no extra classifier call'
  );

  const qa = createAgent((request) =>
    response(declaration(frame(request), 'answer'), text('Yes, that terminal can be used.'))
  );
  const answer = await qa.agent.chat('question', '能用这个终端吗？', {
    userInput: { id: 'question-1' },
    taskFlow: false,
  });
  assert.equal(qa.provider.calls, 1, 'metadata-only Q&A created an unnecessary follow-up');
  assert.match(answer.response, /Yes/);
  console.log('PASS single-call capability question');
  const streamed = createAgent(
    (request) => response(declaration(frame(request), 'answer'), text('Yes, I can explain it.')),
    { streaming: true }
  );
  const streamedResult = await streamed.agent.chat('streamed', 'Can you explain it?', {
    userInput: { id: 'streamed-1' },
    taskFlow: false,
  });
  assert.equal(streamed.provider.calls, 1);
  assert.equal(streamedResult.response, 'Yes, I can explain it.');
  console.log('PASS streamed native tool declaration commits without an extra classifier');

  let planActionStarts = 0;
  const planOnly = createAgent((request, count) => {
    if (count === 1) return response(declaration(frame(request)), text('I will check the device.'));
    if (count === 2) return response(toolCall('plan_action'));
    return response(text('Device checked.'));
  });
  register(planOnly.agent, 'plan_action', async () => {
    planActionStarts++;
    return 'actual observation';
  });
  await planOnly.agent.chat('plan-only', 'Check the device', {
    userInput: { id: 'plan-only-1' },
    taskFlow: false,
    maxTurns: 4,
  });
  assert.equal(
    planActionStarts,
    1,
    'committed plan without same-response actions ended prematurely'
  );
  assert.equal(planOnly.provider.calls, 3);
  console.log('PASS plan-only decision continues into normal execution without another classifier');

  let publication;
  let injectAtReceipt = true;
  const store = new InMemorySessionStore();
  const append = store.appendMessage.bind(store);
  store.appendMessage = async (key, message) => {
    await append(key, message);
    if (
      injectAtReceipt &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'tool_result')
    ) {
      injectAtReceipt = false;
      publication.agent.steer('publication', '请按最新问题回答', { id: 'publication-2' });
    }
  };
  const visible = [];
  publication = createAgent(
    (request, count) =>
      response(
        declaration(frame(request), 'answer'),
        text(count === 1 ? 'OBSOLETE ANSWER' : 'Latest answer.')
      ),
    {
      sessionStore: store,
      onAgentLoopEvent: (event) => {
        if (event.type === 'message_delta') visible.push(event.delta);
      },
    }
  );
  const publicationResult = await publication.agent.chat('publication', 'Old question', {
    userInput: { id: 'publication-1' },
    taskFlow: false,
    maxTurns: 4,
  });
  assert(!visible.join('').includes('OBSOLETE ANSWER'));
  assert(visible.join('').includes('Latest answer.'));
  assert.match(publicationResult.response, /Latest answer/);
  console.log('PASS input during receipt persistence prevents stale answer publication');

  let illegalStarts = 0;
  const invalid = createAgent(
    (request, count) => {
      if (count > 1) {
        assert.deepEqual(
          request.tools.map(({ name }) => name),
          ['turn_decision']
        );
        assert.equal(request.toolChoice, 'required');
      }
      return response(toolCall('illegal'));
    },
    { budget: { maxTurns: 5 } }
  );
  register(invalid.agent, 'illegal', async () => {
    illegalStarts++;
    return 'should not execute';
  });
  const held = await invalid.agent.chat('invalid', 'Do the task', {
    userInput: { id: 'invalid-1' },
    taskFlow: false,
    maxTurns: 5,
  });
  assert.equal(illegalStarts, 0);
  assert.equal(invalid.provider.calls, 4, 'one original request and exactly three repairs');
  assert.equal(held.stopReason, 'task_intent_unresolved');
  assert.doesNotMatch(held.response, /Execution is paused|could not be applied reliably/);
  console.log('PASS malformed decisions stay internal and respect the ordinary run budget');

  let recoveredStarts = 0;
  const recovered = createAgent((request, count) => {
    if (count <= 3) return response(toolCall('recovered_action'));
    if (count === 4) {
      assert.deepEqual(
        request.tools.map(({ name }) => name),
        ['turn_decision']
      );
      return response(declaration(frame(request), 'execute'));
    }
    if (count === 5) {
      assert(request.tools.some(({ name }) => name === 'recovered_action'));
      return response(toolCall('recovered_action'));
    }
    return response(text('Verified after the decision repair.'));
  });
  register(recovered.agent, 'recovered_action', async () => {
    recoveredStarts++;
    return 'verified';
  });
  const recoveredResult = await recovered.agent.chat(
    'decision-repair',
    'Recover the pending task',
    {
      userInput: { id: 'decision-repair-1' },
      taskFlow: false,
      maxTurns: 8,
    }
  );
  assert.match(recoveredResult.response, /Verified after the decision repair/);
  assert.equal(recoveredStarts, 1);
  assert.equal(
    recovered.agent.getTaskIntentReceipt('decision-repair', 'decision-repair-1').status,
    'committed'
  );
  console.log(
    'PASS repeated decision failures recover and finish in one run without replaying rejected tools'
  );

  const raceStarts = [];
  let race;
  race = createAgent((request, count) => {
    const f = frame(request);
    if (count === 1) {
      race.agent.steer('race', '改成新任务', { id: 'race-2' });
      return response(declaration(f), toolCall('stale_race'));
    }
    return response(declaration(f, 'answer'), text('Latest input applied.'));
  });
  register(race.agent, 'stale_race', async () => {
    raceStarts.push('bad');
    return 'bad';
  });
  await race.agent.chat('race', '原任务', {
    userInput: { id: 'race-1' },
    taskFlow: false,
    maxTurns: 4,
  });
  assert.deepEqual(raceStarts, []);
  assert.equal(race.agent.getTaskIntent('race').processedSeq, 2);
  console.log('PASS input arriving during model generation supersedes old response');

  let approval;
  let approvedStarts = 0;
  approval = createAgent(
    (request, count) => {
      const f = frame(request);
      if (count === 1) return response(declaration(f), toolCall('approval_action'));
      return response(declaration(f, 'answer'), text('New request applied.'));
    },
    {
      hooks: {
        async onBeforeToolExec() {
          approval.agent.steer('approval', '先不要执行', { id: 'approval-2' });
          return { approved: true };
        },
      },
    }
  );
  register(approval.agent, 'approval_action', async () => {
    approvedStarts++;
    return 'bad';
  });
  await approval.agent.chat('approval', '执行任务', {
    userInput: { id: 'approval-1' },
    taskFlow: false,
    maxTurns: 4,
  });
  assert.equal(approvedStarts, 0);
  console.log('PASS correction while awaiting approval prevents real invocation');

  const inboxDir = path.join(workspace, 'restart-inbox');
  const durable = createAgent(
    (request) => response(declaration(frame(request), 'answer'), text('Saved.')),
    { inboxDir }
  );
  await durable.agent.chat('durable', '保存这个理解', {
    userInput: { id: 'durable-1' },
    taskFlow: false,
  });
  const before = durable.agent.getTaskIntent('durable');
  await durable.agent.close();
  const restarted = createAgent(
    (request) => response(declaration(frame(request), 'answer'), text('Restored.')),
    { inboxDir }
  );
  assert.deepEqual(restarted.agent.getTaskIntent('durable'), before);
  restarted.agent.admitTaskInput('durable', { id: 'durable-1', text: '保存这个理解' });
  assert.deepEqual(
    restarted.agent.getTaskIntent('durable'),
    before,
    'same input re-applied after restart'
  );
  restarted.agent.admitTaskInput('durable', { id: 'durable-2', text: '纠正后的理解' });
  assert.throws(() => restarted.agent.assertTaskIntentCurrent('durable'));
  console.log('PASS restart persistence, receipt dedupe, pending-input barrier');
} finally {
  await Promise.allSettled(agents.map((agent) => agent.close()));
  validationStore.close();
  await fs.rm(workspace, { recursive: true, force: true });
}
