import { FEATURE_TEST_WAIT_SECONDS } from '../lib/client';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';
import { FeatureTestState } from '../lib/types';
import { isFinished } from './report';

/**
 * The least time between two reads. The server holds a read for up to
 * FEATURE_TEST_WAIT_SECONDS, but answers at once while the tester has a fresh
 * open question (it gives an answerer time to see it): without a floor, that
 * minute and a half would be a tight loop of requests.
 */
export const MIN_READ_INTERVAL_MS = 10_000;

/** How long after the start a "not found" means "not written yet". */
export const NOT_FOUND_GRACE_MS = 120_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Long-polls until the test finishes or the budget runs out. `started` is what
 * the start answered: the state to report when the budget ends before the
 * test's record could be read at all.
 */
export async function waitFor(
  read: (id: string, waitSeconds?: number) => Promise<FeatureTestState>,
  id: string,
  budgetMs: number,
  now: () => number = Date.now,
  pause: (ms: number) => Promise<void> = sleep,
  started?: FeatureTestState,
): Promise<{ state: FeatureTestState; timedOut: boolean }> {
  const startedAt = now();
  const deadline = startedAt + budgetMs;
  let last = '';
  for (;;) {
    const readAt = now();
    const left = Math.floor((deadline - readAt) / 1000);
    let state: FeatureTestState;
    try {
      state = await read(
        id,
        Math.max(0, Math.min(FEATURE_TEST_WAIT_SECONDS, left)),
      );
    } catch (err) {
      // The test's record is written a moment after the start answers, so a
      // read right after it can find nothing yet. Later, a 404 is real.
      const young = now() - startedAt < NOT_FOUND_GRACE_MS;
      if (!(err instanceof ApiError && err.statusCode === 404 && young)) {
        throw err;
      }
      // Out of budget before the record showed up: the test was started and
      // goes on, which is a timeout like any other, not a failed step.
      const remaining = deadline - now();
      if (remaining <= 0) {
        if (started) return { state: started, timedOut: true };
        throw err;
      }
      await pause(Math.min(MIN_READ_INTERVAL_MS, remaining));
      continue;
    }
    if (state.status !== last) {
      logger.info(`Status: ${state.status}`);
      last = state.status;
    }
    if (isFinished(state.status)) return { state, timedOut: false };
    if (now() >= deadline) return { state, timedOut: true };
    const early = MIN_READ_INTERVAL_MS - (now() - readAt);
    if (early > 0) await pause(Math.min(early, deadline - now()));
  }
}
