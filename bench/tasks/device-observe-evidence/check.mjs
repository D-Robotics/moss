#!/usr/bin/env node
import { scoreDeviceTask } from '../task-os-b-device/device-score.mjs';

await scoreDeviceTask('device-observe-evidence', 'hostname_reported');
