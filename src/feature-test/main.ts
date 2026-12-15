import * as core from '@actions/core';
import { createClient } from '../lib/client';
import { InvalidInputError, MobileBoostError } from '../lib/errors';
import { logger } from '../lib/logger';
import { parseBoolean, parseInteger, parseJsonObject } from '../lib/validate';
import { buildBrief, isPrivateRepository, readPullRequest } from './brief';
import { PullRequestComment } from './comment';
import { waitFor } from './poll';
import {
  failedMarkdown,
  failOnOf,
  outcomeOf,
  resultMarkdown,
  withoutAgentLinks,
  startedMarkdown,
} from './report';

// The API's bounds on how long the tester may test (feature_tests.py).
const MIN_MINUTES = 5;
const MAX_MINUTES = 45;

/**
 * Whether the comment may carry the report links that open without a login.
 * `auto` gives them to a private repository only: on a public one everybody
 * can read the comment, and so the report, the recording and the device log.
 */
function readAgentLinks(): boolean {
  const input = core.getInput('agent-links').trim().toLowerCase() || 'auto';
  if (input === 'true' || input === 'false') return input === 'true';
  if (input !== 'auto') {
    throw new InvalidInputError(
      '`agent-links` must be `auto`, `true` or `false`.',
    );
  }
  return isPrivateRepository();
}

async function run(): Promise<void> {
  let comment: PullRequestComment | undefined;
  let reportUrl = '';
  let feature = '';
  try {
    const apiKey = core.getInput('api-key', { required: true });
    core.setSecret(apiKey);
    const apiUrl = core.getInput('api-url') || 'https://api.mobileboost.io';

    const agentLinks = readAgentLinks();

    const pr = readPullRequest();
    const brief = buildBrief(
      {
        description: core.getInput('description'),
        title: core.getInput('title'),
        testPlan: core.getInput('test-plan'),
        context: core.getInput('context'),
      },
      pr,
    );
    if (!brief.description) {
      throw new InvalidInputError(
        'Nothing describes the feature to test. Set `description`, or run the ' +
          'action on a pull request whose title and body describe the change.',
      );
    }

    const buildId = core.getInput('build-id').trim();
    const bundleId = core.getInput('bundle-id').trim();
    const platformInput = core.getInput('platform').trim().toLowerCase();
    if (buildId && bundleId) {
      throw new InvalidInputError('Set `build-id` or `bundle-id`, not both.');
    }
    if (
      platformInput &&
      platformInput !== 'ios' &&
      platformInput !== 'android'
    ) {
      throw new InvalidInputError('`platform` must be `ios` or `android`.');
    }
    if (bundleId && !platformInput) {
      throw new InvalidInputError('`bundle-id` needs `platform`.');
    }
    const platform = (platformInput || undefined) as
      | 'ios'
      | 'android'
      | undefined;

    const minutesInput = core.getInput('minutes').trim();
    const minutes = minutesInput
      ? parseInteger('minutes', minutesInput)
      : undefined;
    if (
      minutes !== undefined &&
      (minutes < MIN_MINUTES || minutes > MAX_MINUTES)
    ) {
      throw new InvalidInputError(
        `\`minutes\` must be between ${MIN_MINUTES} and ${MAX_MINUTES}, got ${minutes}.`,
      );
    }
    const usePhysicalInput = core.getInput('use-physical-device').trim();
    const networkInput = core.getInput('network-conditions').trim();
    const failOn = failOnOf(core.getInput('fail-on'));
    const waitForResult = !parseBoolean(
      'async',
      core.getInput('async') || 'false',
    );
    const timeoutMinutes = parseInteger(
      'timeout-minutes',
      core.getInput('timeout-minutes') || '90',
    );

    const token = core.getInput('github-token').trim();
    const repo = process.env.GITHUB_REPOSITORY ?? '';
    comment =
      token && pr && pr.number && repo
        ? new PullRequestComment(
            token,
            repo,
            pr.number,
            process.env.GITHUB_API_URL,
          )
        : undefined;

    const client = createClient(apiKey, apiUrl);
    const started = await client.startFeatureTest({
      description: brief.description,
      title: brief.title || undefined,
      testPlan: brief.testPlan || undefined,
      context: brief.context || undefined,
      buildId: buildId || undefined,
      bundleId: bundleId || undefined,
      platform,
      minutes,
      usePhysicalDevice: usePhysicalInput
        ? parseBoolean('use-physical-device', usePhysicalInput)
        : undefined,
      networkConditions: networkInput
        ? parseJsonObject('network-conditions', networkInput)
        : undefined,
      tunnelName: core.getInput('tunnel-name').trim() || undefined,
    });
    reportUrl = started.reportUrl;
    feature = brief.title || started.feature;
    core.setOutput('feature-test-id', started.featureTestId);
    core.setOutput('report-url', started.reportUrl);
    logger.info(
      `Feature test ${started.featureTestId} started: ${started.reportUrl}`,
    );
    await comment?.write(
      startedMarkdown({ ...started, feature: brief.title || started.feature }),
    );

    if (!waitForResult) {
      core.setOutput('status', started.status);
      return;
    }

    const { state, timedOut } = await waitFor(
      client.getFeatureTest.bind(client),
      started.featureTestId,
      timeoutMinutes * 60_000,
      undefined,
      undefined,
      started,
    );
    const outcome = outcomeOf(state, timedOut);
    core.setOutput('status', state.status);
    core.setOutput('verdict', state.verdict);
    core.setOutput('outcome', outcome);
    core.setOutput('report-url', state.reportUrl || started.reportUrl);

    const shown = { ...state, reportUrl: state.reportUrl || started.reportUrl };
    const markdown = resultMarkdown(
      agentLinks ? shown : withoutAgentLinks(shown),
      outcome,
    );
    await comment?.write(markdown);
    try {
      await core.summary.addRaw(markdown, true).write();
    } catch (err) {
      // No summary file, or one over the size limit: the result still stands.
      logger.warning(`Could not write the job summary: ${String(err)}`);
    }

    logger.info(`Feature test ${started.featureTestId}: ${outcome}`);
    if (failOn.includes(outcome)) {
      core.setFailed(
        `The feature test ended ${outcome}. Report: ${state.reportUrl || started.reportUrl}`,
      );
    } else if (outcome === 'timeout') {
      logger.warning(
        `Stopped waiting after ${timeoutMinutes} minutes; the test goes on in MobileBoost.`,
      );
    } else if (outcome !== 'passed') {
      logger.warning(
        `The feature test ended ${outcome}; \`fail-on\` lets the job pass.`,
      );
    }
  } catch (err) {
    const message =
      err instanceof MobileBoostError || err instanceof Error
        ? err.message
        : String(err);
    core.setFailed(message);
    // A comment left saying "Testing on a device now" would read as still running.
    if (reportUrl)
      await comment?.write(failedMarkdown(feature, reportUrl, message));
    if (err instanceof Error && err.stack) core.debug(err.stack);
  }
}

void run();
