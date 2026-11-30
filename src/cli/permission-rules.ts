/**
 * Compatibility shim: the permission rule engine is pure policy and lives in
 * the core layer so hosts and the approval policy can share it without
 * importing CLI modules. CLI callers keep this import path.
 */
export * from '@rdk-moss/core/agent/permission-rules.js';
