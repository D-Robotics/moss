import type { Tool } from '@rdk-moss/core/tools/tool-types.js';

// Canonical artifact IO lives in core (shared task runtime); re-exported here
// to keep the SDK surface stable.
export { appendTaskRecord, listTaskRecords } from '@rdk-moss/core/task-runtime/artifacts.js';

export const taskDefineTool: Tool = {
  name: 'task_define',
  description:
    'Define or update a task contract. Only for /goal or an explicit request for a task contract — not ordinary edits.\n' +
    'acceptance_criteria are machine-checked metrics ({metric, expected}). Operators: numeric >= <= > < == != (for example >=30 or ==4); string == and != (for example ==hi); contains; not-contains; exists; matches. Redefining a task_id updates it in place.',
  metadata: {
    leanDescription:
      'Define/update a task contract with machine-checkable acceptance. Not for ordinary chat.',
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: 'The user-level goal in one or two sentences' },
      acceptance_criteria: {
        type: 'array',
        description:
          'What "done" means, checkable against evidence: [{metric, expected, required?, description?}]. expected supports numeric >= <= > < == !=, string == and != (e.g. ==hi), contains, not-contains, exists, matches.',
        items: {
          type: 'object',
          properties: {
            metric: { type: 'string' },
            expected: { type: 'string' },
            required: { type: 'boolean' },
            description: { type: 'string' },
            scope: {
              type: 'string',
              enum: ['device', 'local'],
              description:
                'Targeted tasks default to device_exec measurements; use local for host checks.',
            },
          },
          required: ['metric', 'expected'],
        },
      },
      constraints: { type: 'array', items: { type: 'string' } },
      target_device: { type: 'string', description: 'Device id the task runs on (optional)' },
      expected_behavior: { type: 'string' },
      verification_plan: { type: 'array', items: { type: 'string' } },
      task_id: { type: 'string', description: 'Existing task id when redefining (optional)' },
      expected_revision: { type: 'integer', description: 'Current task revision when updating' },
    },
    required: ['goal', 'acceptance_criteria'],
  },
  execute: async (...args) => (await import('./task-actions.js')).taskDefine(...args),
};

export const taskAcceptanceTool: Tool = {
  name: 'task_acceptance',
  description:
    'Evaluate a task against its evidence. Missing evidence for a required metric fails. Latest evidence per metric wins. Use the bound task or pass its task_id. Re-run after every repair.',
  metadata: {
    leanDescription:
      'Evaluate a task against latest evidence; missing evidence fails. Not for prose success.',
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      task_id: {
        type: 'string',
        description: 'Task contract id from task_define (defaults to the bound task)',
      },
    },
  },
  execute: async (...args) => (await import('./task-actions.js')).taskAcceptance(...args),
};

export const taskPlanUpdateTool: Tool = {
  name: 'task_plan_update',
  description:
    'Publish or update the plan of a task (3-8 concrete steps) for the unified task runtime. Each step: {step_id, title, status?, detail?} with status pending|in_progress|done|failed|skipped. Send the FULL step list every call (latest wins). Use during planning, and mark steps done/failed as execution progresses — this is what the user sees as progress.',
  metadata: {
    leanDescription: 'Publish the 3-8 step plan of a task candidate. Not for ordinary chat.',
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'Task id from task_define' },
      expected_revision: { type: 'integer', description: 'Current task revision when updating' },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            step_id: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string' },
            detail: { type: 'string' },
          },
          required: ['step_id', 'title'],
        },
      },
    },
    required: ['task_id', 'steps'],
  },
  execute: async (...args) => (await import('./task-actions.js')).taskPlanUpdate(...args),
};

export const recordFailureTool: Tool = {
  name: 'record_failure',
  description:
    'Record a failure (symptom, stage, later diagnosis and root cause). Pass failure_id to update the same row or mark it resolved.',
  metadata: {
    leanDescription:
      'Record a failure with symptom, stage and later root cause. Not for unverified guesses.',
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'Task id the failure belongs to' },
      symptom: {
        type: 'string',
        description:
          'What was observed going wrong, e.g. "camera_fps expected >=30, observed 17.2"',
      },
      stage: {
        type: 'string',
        description: 'Where it surfaced: executing|verifying|diagnosing|repairing|reverifying',
      },
      diagnosis: { type: 'string', description: 'Your analysis of why it failed' },
      root_cause: { type: 'string', description: 'The identified root cause' },
      evidence_ids: { type: 'array', items: { type: 'string' } },
      failure_id: { type: 'string', description: 'Existing failure id when updating a failure' },
      resolved: { type: 'boolean', description: 'Mark the failure resolved (default false)' },
    },
    required: ['task_id', 'symptom'],
  },
  execute: async (...args) => (await import('./task-actions.js')).recordFailure(...args),
};

export const recordRepairTool: Tool = {
  name: 'record_repair',
  description:
    'Record the repair for a failure: what you changed, which files, whether a redeploy is needed/done. Pairs with record_failure — together they form the failure→diagnosis→repair trail the user reads.',
  metadata: {
    leanDescription:
      'Record the repair for a failure: what changed, files, redeploy needed. Not for the fix itself.',
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'Task id the repair belongs to' },
      action: { type: 'string', description: 'What was changed to fix the failure' },
      failure_id: { type: 'string', description: 'Failure id from record_failure (optional)' },
      changed_files: { type: 'array', items: { type: 'string' } },
      redeployed: { type: 'boolean', description: 'Whether the fix was redeployed to the device' },
    },
    required: ['task_id', 'action'],
  },
  execute: async (...args) => (await import('./task-actions.js')).recordRepair(...args),
};

export const taskTools: Tool[] = [
  taskDefineTool,
  taskAcceptanceTool,
  taskPlanUpdateTool,
  recordFailureTool,
  recordRepairTool,
];
