import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const tsRuntimeFiles = ['src/**/*.ts', 'packages/*/src/**/*.ts'];
const repositoryScriptFiles = ['*.mjs', 'scripts/**/*.mjs'];
const configurationFiles = ['eslint.config.mjs', '*.config.{js,mjs,cjs}'];

const nodeLanguageOptions = {
  ecmaVersion: 'latest',
  sourceType: 'module',
  globals: globals.node,
};

const javascriptRules = {
  ...js.configs.recommended.rules,
  'no-constant-condition': 'off',
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-unused-vars': [
    'error',
    {
      argsIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
    },
  ],
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/docs-api/**',
      '.claude/**',
      '.codegraph/**',
      '.moss/**',
      '.omx/**',
      '.qoder/**',
      '.workbuddy/**',
      '.tmp/**',
    ],
  },
  {
    name: 'moss/repository-scripts',
    files: repositoryScriptFiles,
    languageOptions: nodeLanguageOptions,
    rules: javascriptRules,
  },
  {
    name: 'moss/configuration',
    files: configurationFiles,
    languageOptions: nodeLanguageOptions,
    rules: javascriptRules,
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: tsRuntimeFiles,
  })),
  {
    name: 'moss/typescript-runtime',
    files: tsRuntimeFiles,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          disallowTypeAnnotations: false,
          fixStyle: 'inline-type-imports',
          prefer: 'type-imports',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': ['error', { ignoreIIFE: true, ignoreVoid: true }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CatchClause TSAnyKeyword',
          message:
            'Catch values must remain unknown and be narrowed before use; catch (error: any) is forbidden.',
        },
      ],
      'no-constant-condition': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  // ---- 架构边界：依赖只能指向内层（见 docs/superpowers/plans/2026-09-28-moss-clean-architecture-cleanup.md §0.3）
  {
    name: 'moss/boundary-root',
    files: ['packages/foundation/src/errors.ts', 'packages/foundation/src/logger.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ regex: '\\.', message: '根级 errors/logger 不得依赖任何模块' }] },
      ],
    },
  },
  {
    name: 'moss/boundary-contracts',
    // contracts 是依赖图的最内层：不得 import 任何内部包。这条必须匹配包名——
    // tsc 能经 node_modules 链接解析到兄弟包的 dist 并静默编译，所以一个
    // contracts -> foundation 的 import 会无声地造出包环。相对路径逃逸由各包
    // tsconfig 的 rootDir 挡住（TS6059），不在这里重复。
    files: ['packages/contracts/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/',
              message: 'contracts 是共享内核，不得依赖任何内部包',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-utils-safety',
    files: ['packages/foundation/src/utils/**/*.ts', 'packages/foundation/src/safety/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '\\.\\./(safety|provider|context|core|tools|cli)/',
              message: 'utils/safety 是底层，不得依赖上层模块',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-foundation-package',
    files: ['packages/foundation/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/(?!contracts)',
              message: 'foundation 包只依赖 @rdk-moss/contracts；其余包依赖必须走上层',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-ai-package',
    // The ai package owns both the provider implementations and the LLM port
    // they share, so inside the package relative imports are the port edges.
    // Outside the package the only allowed dependency is the inner layers.
    files: ['packages/ai/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/(?!contracts|foundation)',
              message: 'ai 包只依赖 @rdk-moss/contracts 与 @rdk-moss/foundation',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-context-package',
    // Context owns compaction, pruning and token accounting. It may only
    // reach the inner layers; anything upward goes through a port.
    files: ['packages/context/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/(?!contracts|foundation)',
              message: 'context 包只依赖 @rdk-moss/contracts 与 @rdk-moss/foundation',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-core-package',
    // Core owns the agent loop, sessions, tools pipeline, task engine and the
    // domain subsystems. It may reach every inner package; UI layers are out.
    files: ['packages/core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/(?!contracts|foundation|ai|context|device)',
              message: 'core 包只依赖 contracts/foundation/ai/context/device',
            },
            { regex: '^@rdk-moss/agent', message: 'core 包不得依赖根组装包' },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-device-package',
    // The device package owns the SSH connection and shell protocol. It may
    // only reach the inner layers; shared types go through contracts.
    files: ['packages/device/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/(?!contracts|foundation)',
              message: 'device 包只依赖 @rdk-moss/contracts 与 @rdk-moss/foundation',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-loop-engine',
    // core/loop is the turn engine. core/loop-hooks is the product layer that
    // supplies its completion gates through AgentLoopExtensions.completionGate.
    // The engine takes hooks as parameters and never imports one, and it reaches
    // the product only through LoopPorts: type imports are allowed, runtime
    // imports of session, subagent, task, agent, skills, prompts, the tool
    // executor and the process registry are not.
    files: ['packages/core/src/loop/**/!(*.d).ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^\\.\\./loop-hooks/',
              message: 'loop 引擎不得依赖产品钩子层；钩子经 AgentLoopExtensions / AgentHooks 注入',
            },
            {
              regex:
                '^\\.\\./(session|subagent|task|agent|skills|prompts|mcp|task-runtime|rsi|capabilities|experience)/',
              allowTypeImports: true,
              message:
                'loop 引擎在运行时只经 LoopPorts 调用产品实现（run-agent-loop.ts 绑定）；这里只允许类型导入',
            },
            {
              regex: '^\\.\\./tools/(execute-tool-call|background-process-registry)\\.js$',
              allowTypeImports: true,
              message:
                'loop 引擎不直接加载工具执行器或后台进程注册表；它们经 LoopPorts（executeToolCall / backgroundJobs）注入',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-loop-hooks',
    // The host (core/agent) imports the gates, so a gate importing the host
    // would close a cycle.
    files: ['packages/core/src/loop-hooks/**/!(*.d).ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^\\.\\./agent/',
              message: 'loop 钩子层不得依赖 agent 宿主（moss-agent 引用钩子，反向即成环）',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-mcp',
    // v0.16 MCP 客户端端口（src/core/mcp）：只许依赖内层
    // (contracts/errors/logger/utils/safety/provider/context) 与 core 内部共享类型；
    // 禁止依赖 src/tools 具体工具实现、UI 层与 core 其他子系统。
    files: ['packages/core/src/mcp/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '\\.\\./\\.\\./tools/',
              message: 'mcp 端口不得依赖 src/tools 具体工具实现（契约经 core/tools 类型）',
            },
            { regex: '\\.\\./\\.\\./cli/', message: 'mcp 端口不得依赖 UI 层' },
            {
              regex: '\\.\\./\\.\\./core/',
              message: 'mcp 端口不得依赖 core 其他子系统（agent/loop/session/subagent）',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-tools-package',
    files: ['packages/tools/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^@rdk-moss/(?!contracts|foundation|ai|context|device|core)',
              message: 'tools 包只依赖 contracts/foundation/ai/context/device/core',
            },
          ],
        },
      ],
    },
  }
);
