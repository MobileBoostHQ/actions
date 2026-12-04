import { FEATURE_TEST_WAIT_SECONDS } from '../lib/client';
import { logger } from '../lib/logger';
import { FeatureTestState } from '../lib/types';
import { isFinished } from './report';

/**
 * Long-polls until the test finishes or the budget runs out. Each read is held
 * by the server for up to FEATURE_TEST_WAIT_SECONDS, so this makes a request
 * every 40 seconds or so, not a tight loop.
 */
export async function waitFor(
  read: (id: string, waitSeconds?: number) => Promise<FeatureTestState>,
  id: string,
  budgetMs: number,
  now: () => number = Date.now,
): Promise<{ state: FeatureTestState; timedOut: boolean }> {
  const deadline = now() + budgetMs;
  let last = '';
  for (;;) {
    const left = Math.floor((deadline - now()) / 1000);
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
  }
}
