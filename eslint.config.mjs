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
    files: ['packages/contracts/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '\\.\\./(errors|logger|utils|safety|provider|context|core|tools|cli)',
              message: 'contracts 是共享内核，不得依赖上层模块',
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
  // core 的 tools 边界按文件深度拆两个块：`../` 段数与文件深度相同时才指向 src/tools
  // （core 内部管线 src/core/tools/ 用 `./tools/` 或 `../tools/` 到达，必须放行）。
  {
    name: 'moss/boundary-core-depth1',
    files: ['src/core/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '\\.\\./tools/',
              message: 'core 只依赖 contracts/provider/context；src/tools 具体工具实现禁止',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'moss/boundary-core',
    files: ['src/core/*/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // 后台完成的 tracker/注册表已归位到 core/tools（core 自有的工具管线），
              // core 对 src/tools（外层具体实现）的引用为硬边界。
              regex: '\\.\\./\\.\\./tools/',
              message: 'core 只依赖 contracts/provider/context；src/tools 具体工具实现禁止',
            },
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
    name: 'moss/boundary-mcp',
    // v0.16 MCP 客户端端口（src/core/mcp）：只许依赖内层
    // (contracts/errors/logger/utils/safety/provider/context) 与 core 内部共享类型；
    // 禁止依赖 src/tools 具体工具实现、UI 层与 core 其他子系统。
    files: ['src/core/mcp/**/*.ts'],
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
    name: 'moss/boundary-tools',
    files: ['src/tools/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '\\.\\./cli/',
              message: '工具层不得依赖 UI 层（交互能力经 core 端口注入）',
            },
          ],
        },
      ],
    },
  }
);
