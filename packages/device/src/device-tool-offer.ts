/**
 * Which device tools the model may see. The names match `deviceTools` in
 * src/tools/device-tools.ts; a spec locks the two lists together.
 */
import type { DeviceTargetResolver } from '@rdk-moss/contracts/device.js';
import { resolveDefaultDeviceTarget } from './device-target.js';

export const DEVICE_TOOL_NAMES: readonly string[] = [
  'device_info',
  // The canonical probe (AGENTS.md: kind=info/processes/resources/…) needs a
  // device like every other device tool; leaving it off this list declared it in
  // every prompt, including device-less and plain-Q&A runs, where its only
  // possible answer is "no device configured". Measured in B05: ~1 KB per turn.
  'device_probe',
  'device_exec',
  'device_sync',
  'device_file_read',
  'device_file_list',
  'device_file_write',
  'device_deploy',
  'device_processes',
  'device_resources',
  'device_temperature',
  'device_robotics_status',
  'device_network',
  'device_cameras',
];

const DEVICE_TOOL_NAME_SET = new Set(DEVICE_TOOL_NAMES);

export function isDeviceToolName(name: string): boolean {
  return DEVICE_TOOL_NAME_SET.has(name);
}

/**
 * True when a process-wide source or a supplied resolver names a device. The
 * resolver's answer is only known when the tool runs, so its presence offers
 * the tools and `null` then returns the missing-target help from the tool.
 */
export function deviceTargetConfigured(resolver?: DeviceTargetResolver): boolean {
  if (resolver) return true;
  return resolveDefaultDeviceTarget() !== null;
}
