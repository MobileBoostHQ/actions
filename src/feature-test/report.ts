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

/** What `fail-on` is when the workflow leaves it out, or leaves it empty. */
export const DEFAULT_FAIL_ON = 'failed,error,incomplete';

/**
 * The outcomes that fail the job, from the `fail-on` input. Only the word
 * `none` turns failing off. An empty value is the default, not "nothing": a
 * workflow that writes `fail-on: ${{ vars.UNSET }}` must not lose its gate
 * without anyone noticing.
 */
export function failOnOf(input: string): string[] {
  const named = parseCsv(input).map((o) => o.toLowerCase());
  const outcomes = (named.length ? named : parseCsv(DEFAULT_FAIL_ON)).filter(
    (o) => o !== 'none',
  );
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
 * The result, for the PR comment and the job summary: verdict, one table of
 * the checks and the questions the tester asked. Every check links to its
 * place in the report, once for a person (the web app) and once for a coding
 * agent (JSON, no login). The tester's summary and the bugs stay in the
 * report: a failed check's links open on the bug that explains it. Long lists
 * are cut; the report has everything.
 */
export function resultMarkdown(
  state: FeatureTestState,
  outcome: string,
): string {
  // No JSON column when the links are off: see withoutAgentLinks.
  const agentUrl = safeUrl(state.agentReportUrl);
  const agentLinks =
    Boolean(agentUrl) ||
    state.checks.some((check) => safeUrl(check.agentReportUrl));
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
  if (state.error) lines.push('', quote(state.error));

  if (state.checks.length) {
    lines.push(
      '',
      `**Checks (${state.checks.length})**`,
      '',
      `| Result | Expectation | Platform link |${agentLinks ? ' JSON link |' : ''}`,
      `| --- | --- | --- |${agentLinks ? ' --- |' : ''}`,
    );
    for (const check of state.checks.slice(0, 15)) {
      lines.push(
        `| ${cell(check.result || '-')} | ${cell(check.expectation)} | ${linkCells(check, agentLinks)} |`,
      );
    }
    if (state.checks.length > 15)
      lines.push(
        `| ... | and ${state.checks.length - 15} more | |${agentLinks ? ' |' : ''}`,
      );
  }
  if (state.questions.length) {
    lines.push('', '**Questions asked during testing**');
    for (const q of state.questions.slice(0, 5)) {
      lines.push(`- ${line(q.question)}`);
      if (q.answer) lines.push(`  - Answer: ${line(q.answer)}`);
    }
    if (state.questions.length > 5)
      lines.push(`- and ${state.questions.length - 5} more`);
  }
  lines.push(
    '',
    `[Open the full report](${state.reportUrl}) for screenshots and the recording.`,
  );
  if (agentUrl) {
    lines.push(
      '',
      `Coding agents: the [report as JSON](${agentUrl}) and the JSON links ` +
        'open without a login, for 30 days.',
    );
  }
  return lines.join('\n');
}

/** The two link columns every bug and check row ends on. */
/**
 * The link cells of one check: the report in the web app, opened on it, and,
 * when the comment has that column, the same place as JSON for a coding
 * agent. A cell is empty when the API sent no such link.
 */
function linkCells(
  item: { reportUrl: string; agentReportUrl: string },
  agentLinks: boolean,
): string {
  const report = safeUrl(item.reportUrl);
  const agent = safeUrl(item.agentReportUrl);
  const cells = [report ? `[Open](${report})` : ''];
  if (agentLinks) cells.push(agent ? `[JSON](${agent})` : '');
  return cells.join(' | ');
}

/**
 * The state without its links that open with no login. Anyone who reads the
 * comment or the job summary can follow them, so a public repository gets
 * them only when the workflow asks.
 */
export function withoutAgentLinks(state: FeatureTestState): FeatureTestState {
  return {
    ...state,
    agentReportUrl: '',
    checks: state.checks.map((check) => ({ ...check, agentReportUrl: '' })),
    bugs: state.bugs.map((bug) => ({ ...bug, agentReportUrl: '' })),
  };
}

/**
 * A link from the API, only when it is a plain http(s) URL that cannot end the
 * Markdown link, or the table cell, it is written into.
 */
function safeUrl(url: string): string {
  return /^https?:\/\/[^\s()<>|\\]+$/.test(url) ? url : '';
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
 * is not a link, so nobody clicks through the bot's comment to an address the
 * tester was fed. Where a backslash does not stop GitHub (it still links
 * `\#123` and a URL after `_` or a digit), a zero-width space does.
 */
function escape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/\\/g, '\\\\')
    .replace(/[[\]()!]/g, (c) => `\\${c}`)
    .replace(/#/g, '#\u200b')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '@​')
    .replace(/(https?|ftp):\/\//gi, '$1:\u200b//')
    .replace(/www\./gi, 'www\u200b.')
    .replace(/GH-(?=\d)/gi, (m) => `${m}\u200b`);
}
