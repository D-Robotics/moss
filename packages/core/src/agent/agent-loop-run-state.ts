import type { AgentLoopParams } from '../loop/agent-loop-types.js';
import type { ToolCall } from '../tools/tool-types.js';
import type { AgentHooks } from './agent-hooks.js';
import type { createMossAgentLoopEventAdapter } from './moss-agent-loop-adapter.js';

export interface AgentLoopRunState {
  activeToolCalls: Map<string, ToolCall>;
  lastAgentFatalError: string | undefined;
  completedToolCalls: number;
}

export interface AgentLoopRun {
  capabilityExpansions: readonly import('./moss-agent-types.js').CapabilityExpansion[];
  params: AgentLoopParams;
  state: AgentLoopRunState;
  hooks: AgentHooks | undefined;
  maxTurns: number | null;
  abortSignal: AbortSignal;
  adapter: ReturnType<typeof createMossAgentLoopEventAdapter>;
  sessionKey: string;
  userMessage: string;
  steeringIntent?: import('./steering-intent-gate.js').SteeringIntentGate;
}
