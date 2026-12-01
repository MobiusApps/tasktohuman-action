// Wait mode: reads the task every interval until it is finished or the wait times out. A read that fails for a
// passing reason (a 429, a 5xx, no answer: the API client has retried already) is logged and the next interval tries
// again; a refusal (401, 403, 404) ends the wait at once.

import { ApiError } from "./api.mjs";

const FINISHED = new Set(["resolved", "expired", "cancelled"]);

export function isFinished(task) {
  return FINISHED.has(task?.state);
}

/** { task, timedOut }: the last task read (the created one when no read succeeded). `now()` and `sleep(ms)` are
 *  injected so tests do not wait. */
export async function waitForTask(api, created, { timeoutMs, intervalMs, now, sleep, log }) {
  const deadline = now() + timeoutMs;
  let task = created;
  for (;;) {
    if (isFinished(task)) return { task, timedOut: false };
    const left = deadline - now();
    if (left <= 0) return { task, timedOut: true };
    await sleep(Math.min(intervalMs, left));
    try {
      task = await api.getTask(created.id);
    } catch (error) {
      const passing = error instanceof ApiError && (error.status === undefined || error.status === 429 || error.status >= 500);
      if (!passing) throw error;
      log.warning(`Reading the task failed, trying again at the next interval: ${error.describe()}`);
    }
  }
}
