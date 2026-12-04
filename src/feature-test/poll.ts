import { FEATURE_TEST_WAIT_SECONDS } from '../lib/client';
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

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Long-polls until the test finishes or the budget runs out. */
export async function waitFor(
  read: (id: string, waitSeconds?: number) => Promise<FeatureTestState>,
  id: string,
  budgetMs: number,
  now: () => number = Date.now,
  pause: (ms: number) => Promise<void> = sleep,
): Promise<{ state: FeatureTestState; timedOut: boolean }> {
  const deadline = now() + budgetMs;
  let last = '';
  for (;;) {
    const readAt = now();
    const left = Math.floor((deadline - readAt) / 1000);
    const state = await read(
      id,
      Math.max(0, Math.min(FEATURE_TEST_WAIT_SECONDS, left)),
    );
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
