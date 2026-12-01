/**
 * Explicit device-trust ledger.
 *
 * The approval hook grants a one-shot token when it allows a destructive
 * call (user confirmed, allow rule, or full trust). The device tool consumes
 * that token so a host that skipped the hook still refuses the destructive
 * tier unless `MOSS_DEVICE_TRUST` / `MOSS_DEVICE_TRUST_DEVICES` says otherwise.
 *
 * A host with its own approval layer has none of those and already approved
 * the call in `onBeforeToolExec`; `DeviceApprovalPolicy` is how it says so.
 * The gate consults it only for the gated tiers, only after the ledger, and
 * only an exact `true` grants.
 */
import type {
  DeviceApprovalPolicy,
  DeviceOperationClassification,
} from '@rdk-moss/contracts/device.js';
import type { DeviceRiskClassification } from './device-risk.js';

interface DeviceOperationGrant {
  toolName: string;
  operand: string;
}

/** Keyed by tool call id. A grant cannot be spent by a later identical command. */
const grants = new Map<string, DeviceOperationGrant>();

export function grantDeviceOperation(toolName: string, operand: string, toolCallId: string): void {
  if (!toolCallId) return;
  grants.delete(toolCallId);
  grants.set(toolCallId, { toolName, operand });
  while (grants.size > 32) {
    const oldest = grants.keys().next().value;
    if (oldest === undefined) break;
    grants.delete(oldest);
  }
}

/**
 * Consume the grant for this tool call. The entry is deleted even when the
 * operand does not match, so a call id cannot be replayed.
 */
export function consumeDeviceGrant(
  toolName: string,
  operand: string,
  toolCallId: string | undefined
): boolean {
  if (!toolCallId) return false;
  const grant = grants.get(toolCallId);
  if (!grant) return false;
  grants.delete(toolCallId);
  return grant.toolName === toolName && grant.operand === operand;
}

export function isDeviceTrustEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.MOSS_DEVICE_TRUST ?? '').trim().toLowerCase();
  return raw === 'full' || raw === '1' || raw === 'true' || raw === 'yes';
}

export function parseDeviceTrustList(raw: string | undefined): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    ),
  ];
}

export function deviceIdsMatchTrustList(
  deviceIds: readonly string[],
  trusted: readonly string[]
): boolean {
  if (trusted.includes('*')) return true;
  const allowed = new Set(trusted);
  return deviceIds.some((id) => id.trim() !== '' && allowed.has(id.trim()));
}

export function currentDeviceIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const ids = [env.MOSS_DEVICE_HOST, env.MOSS_DEVICE_ID];
  return [...new Set(ids.map((id) => (id ?? '').trim()).filter((id) => id.length > 0))];
}

/**
 * The host's standing approval, if it supplied one. Never consulted for an
 * ungated tier, whatever the caller passes: readonly and reversible
 * operations are not gated in the first place, and a policy must not become
 * a second opinion on them. A predicate grants only when it answers exactly
 * `true`; anything else — `false`, undefined, a truthy non-boolean from a
 * JavaScript host — leaves the operation refused.
 */
function hostApprovedDeviceOperation(
  policy: DeviceApprovalPolicy | undefined,
  toolName: string,
  classification: DeviceRiskClassification
): boolean {
  if (policy === undefined) return false;
  const { tier } = classification;
  if (tier !== 'sensitive' && tier !== 'destructive') return false;
  if (typeof policy === 'boolean') return policy;
  const operation: DeviceOperationClassification = {
    tier,
    signal: classification.signal,
    reason: classification.reason,
    operand: classification.operand,
  };
  return policy({ toolName, operation }) === true;
}

/**
 * Destructive operations run only with an env trust, a per-device env
 * allowlist, a one-shot grant from the approval hook, or the host's own
 * approval of that tier. Other tiers run.
 *
 * `policy` is the host's `DeviceApprovalPolicy`. It changes nothing for the
 * CLI (which passes none): the grant is still consumed first, so an entry
 * never outlives the call it was issued for, whether the ledger or the host
 * is what admits that call.
 */
export function permitDeviceOperation(
  classification: DeviceRiskClassification,
  toolName: string,
  env: NodeJS.ProcessEnv = process.env,
  toolCallId?: string,
  policy?: DeviceApprovalPolicy
): boolean {
  if (classification.tier !== 'destructive' && classification.tier !== 'sensitive') return true;
  if (isDeviceTrustEnv(env)) return true;
  if (
    deviceIdsMatchTrustList(
      currentDeviceIds(env),
      parseDeviceTrustList(env.MOSS_DEVICE_TRUST_DEVICES)
    )
  ) {
    return true;
  }
  const granted = consumeDeviceGrant(toolName, classification.operand, toolCallId);
  return granted || hostApprovedDeviceOperation(policy, toolName, classification);
}
