/**
 * Run retention activity — the host-side wrapper that lets the daily durable
 * schedule drive `RunRetentionService`. Runs in the worker process.
 */

import type { RunRetentionResult } from '@/services/RunRetentionService';
import { applyRunRetention } from '@/services/RunRetentionService';

/**
 * Trim decided proposals and finished mission runs past their retention
 * periods. Each half is null when its setting is off.
 */
export async function applyRunRetentionActivity(): Promise<RunRetentionResult> {
  return applyRunRetention();
}
