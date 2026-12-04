import { formatDuration } from '../lib/format';
import { FeatureTestState } from '../lib/types';

/** Statuses after which a feature test changes no more. */
export const FINISHED_STATUSES = [
  'completed',
  'incomplete',
  'error',
  'cancelled',
];

export function isFinished(status: string): boolean {
  return FINISHED_STATUSES.includes(status.toLowerCase());
}

/**
 * The outcome the `fail-on` input names: the verdict once the test completed
 * (passed, failed, blocked, inconclusive), otherwise how it ended (error,
 * incomplete, cancelled), or `timeout` when the action stopped waiting.
 */
export function outcomeOf(state: FeatureTestState, timedOut: boolean): string {
  if (timedOut) return 'timeout';
  const status = state.status.toLowerCase();
  if (status === 'completed')
    return state.verdict.toLowerCase() || 'inconclusive';
  return status;
}

export const OUTCOMES = [
  'passed',
  'failed',
  'blocked',
  'inconclusive',
  'error',
  'incomplete',
  'cancelled',
  'timeout',
];

const ICON: Record<string, string> = {
  passed: '✅',
  failed: '❌',
  blocked: '⛔',
  inconclusive: '❔',
  error: '⚠️',
  incomplete: '⚠️',
  cancelled: '⏹️',
  timeout: '⏳',
};

/** A marker so the action finds and updates its own comment on the PR. */
export const COMMENT_MARKER = '<!-- mobileboost-feature-test -->';

/** The comment posted while the test runs. */
export function startedMarkdown(state: FeatureTestState): string {
  return [
    COMMENT_MARKER,
    `### MobileBoost feature test: ${escape(state.feature) || 'started'}`,
    '',
    `🧪 Testing on a device now. [Follow the report](${state.reportUrl})`,
  ].join('\n');
}

/**
 * The result, for the PR comment and the job summary: verdict, the tester's
 * summary, bugs, checks and questions, and the report link. Long lists are cut;
 * the report has everything.
 */
export function resultMarkdown(
  state: FeatureTestState,
  outcome: string,
): string {
  const lines: string[] = [
    COMMENT_MARKER,
    `### MobileBoost feature test: ${escape(state.feature) || state.featureTestId}`,
    '',
    `${ICON[outcome] ?? ''} **${label(outcome)}**` +
      (state.device ? ` on ${escape(state.device)}` : '') +
      (state.elapsedSeconds
        ? ` ${outcome === 'timeout' ? 'after' : 'in'} ${formatDuration(state.elapsedSeconds * 1000)}`
        : ''),
  ];
  if (outcome === 'timeout') {
    lines.push(
      '',
      'The action stopped waiting; the test goes on in MobileBoost.',
    );
  }
  if (state.summary) lines.push('', quote(state.summary));
  if (state.error) lines.push('', quote(state.error));

  if (state.bugs.length) {
    lines.push('', `**Bugs (${state.bugs.length})**`);
    for (const bug of state.bugs.slice(0, 10)) {
      const severity = bug.severity ? ` _(${escape(bug.severity)})_` : '';
      lines.push(`- ${escape(bug.title)}${severity}`);
    }
    if (state.bugs.length > 10)
      lines.push(`- and ${state.bugs.length - 10} more`);
  }
  if (state.checks.length) {
    lines.push(
      '',
      `**Checks (${state.checks.length})**`,
      '',
      '| Result | Expectation |',
      '| --- | --- |',
    );
    for (const check of state.checks.slice(0, 15)) {
      lines.push(
        `| ${escape(check.result || '-')} | ${cell(check.expectation)} |`,
      );
    }
    if (state.checks.length > 15)
      lines.push(`| ... | and ${state.checks.length - 15} more |`);
  }
  const open = state.questions.filter((q) => !q.answer);
  if (open.length) {
    lines.push('', '**Questions nobody answered**');
    for (const q of open.slice(0, 5)) lines.push(`- ${escape(q.question)}`);
  }
  lines.push(
    '',
    `[Open the full report](${state.reportUrl}) for screenshots and the recording.`,
  );
  return lines.join('\n');
}

function label(outcome: string): string {
  if (outcome === 'timeout') return 'Still running';
  return outcome.charAt(0).toUpperCase() + outcome.slice(1);
}

function quote(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `> ${escape(line)}`)
    .join('\n');
}

function cell(text: string): string {
  return escape(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * The tester writes these strings from what it saw in the app. Keep them
 * from opening HTML, mentioning people or closing the comment's marker.
 */
function escape(text: string): string {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@​');
}
