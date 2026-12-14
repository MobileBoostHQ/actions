import { InvalidInputError } from '../lib/errors';
import { formatDuration } from '../lib/format';
import { FeatureTestState } from '../lib/types';
import { parseCsv } from '../lib/validate';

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

/**
 * The outcomes that fail the job, from the `fail-on` input. action.yml carries
 * the default, so an empty value is one the workflow wrote: like `none`, it
 * means no outcome fails the job and the result is only reported.
 */
export function failOnOf(input: string): string[] {
  const outcomes = parseCsv(input)
    .map((o) => o.toLowerCase())
    .filter((o) => o !== 'none');
  const unknown = outcomes.filter((o) => !OUTCOMES.includes(o));
  if (unknown.length) {
    throw new InvalidInputError(
      `\`fail-on\` has ${unknown.join(', ')}; use any of ${OUTCOMES.join(', ')}, or none.`,
    );
  }
  return outcomes;
}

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
    `### MobileBoost feature test: ${line(state.feature) || 'started'}`,
    '',
    `🧪 Testing on a device now. [Follow the report](${state.reportUrl})`,
  ].join('\n');
}

/** The comment when the action itself failed after the test started. */
export function failedMarkdown(
  feature: string,
  reportUrl: string,
  message: string,
): string {
  return [
    COMMENT_MARKER,
    `### MobileBoost feature test: ${line(feature) || 'started'}`,
    '',
    `⚠️ The action stopped before the result: ${line(message)}`,
    '',
    `The test may still be running. [Open the report](${reportUrl})`,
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
    `### MobileBoost feature test: ${line(state.feature) || state.featureTestId}`,
    '',
    `${ICON[outcome] ?? ''} **${label(outcome)}**` +
      (state.device ? ` on ${line(state.device)}` : '') +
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
  if (state.timeLimitMinutes) {
    const limit =
      state.timeLimitMinutes > 0
        ? `its ${state.timeLimitMinutes}-minute time limit`
        : 'its time limit';
    lines.push(
      '',
      `Stopped at ${limit} before the tester finished: checks marked aborted ` +
        'or not_run say nothing about the feature. Raise `minutes` or narrow ' +
        'the description to cover them.',
    );
  }
  if (state.summary) lines.push('', quote(state.summary));
  if (state.error) lines.push('', quote(state.error));

  if (state.bugs.length) {
    lines.push('', `**Bugs (${state.bugs.length})**`);
    for (const bug of state.bugs.slice(0, 10)) {
      const severity = bug.severity ? ` _(${line(bug.severity)})_` : '';
      lines.push(`- ${line(bug.title)}${severity}`);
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
        `| ${cell(check.result || '-')} | ${cell(check.expectation)} |`,
      );
    }
    if (state.checks.length > 15)
      lines.push(`| ... | and ${state.checks.length - 15} more |`);
  }
  const open = state.questions.filter((q) => !q.answer);
  if (open.length) {
    lines.push('', '**Questions nobody answered**');
    for (const q of open.slice(0, 5)) lines.push(`- ${line(q.question)}`);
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
    .map((part) => `> ${escape(part)}`)
    .join('\n');
}

/** One table cell: no pipes or line breaks to end it early. */
function cell(text: string): string {
  return line(text).replace(/\|/g, '\\|');
}

/** One line of a list item or heading: a line break would end it early. */
function line(text: string): string {
  return escape(text)
    .replace(/\s*\r?\n\s*/g, ' ')
    .trim();
}

/**
 * The tester writes these strings from what it saw in the app, and the app and
 * the PR body can steer it, so they must not turn into markup the bot vouches
 * for: no HTML (or a way to close the hidden marker), no @-mentions, no link
 * or image syntax to disguise a URL, and no `#123`, `GH-123` or
 * `owner/repo#123` references that ping other issues. A URL stays readable but
 * is not a link: a zero-width space keeps GitHub from making one, so nobody
 * clicks through the bot's comment to an address the tester was fed.
 */
function escape(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/[[\]()!#]/g, (c) => `\\${c}`)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '@​')
    .replace(/\b(https?|ftp):\/\//gi, '$1:\u200b//')
    .replace(/\bwww\./gi, 'www\u200b.')
    .replace(/\bGH-(?=\d)/gi, (m) => `${m}\u200b`);
}
