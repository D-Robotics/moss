#!/usr/bin/env node
import { scoreDeviceTask } from './device-score.mjs';

await scoreDeviceTask('task-os-b-device', 'runtime_healthy');
