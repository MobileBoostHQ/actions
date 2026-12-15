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
 * The result, for the PR comment and the job summary: verdict, the bugs each
 * with the failed checks it explains, the blocked checks, the passed checks,
 * and the questions the tester asked. Every bug and check links to
 * its place in the report, once for a person (the web app) and once for a
 * coding agent (JSON, no login). The tester's own summary stays in the
 * report. Long lists are cut; the report has everything.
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
  if (state.error) lines.push('', quote(state.error));

  // One table for all three sections, so their columns line up: GitHub sizes
  // each table to its own content, and separate ones come out in three widths.
  const { byBug, unexplained, blocked, passed } = sortChecks(state);
  const rows: string[] = [];
  if (state.bugs.length || unexplained.length) {
    rows.push(sectionRow('Bugs derived from failed checks', state.bugs.length));
    state.bugs.slice(0, MAX_BUGS).forEach((bug, index) => {
      const severity = bug.severity ? ` _(${line(bug.severity)})_` : '';
      rows.push(
        `| **Bug** | **${cell(bug.title)}**${severity} | ${linkCells(bug)} |`,
        ...(byBug[index] ?? []).map(checkRow),
      );
    });
    if (state.bugs.length > MAX_BUGS)
      rows.push(`| ... | and ${state.bugs.length - MAX_BUGS} more | | |`);
    if (unexplained.length) {
      // A failed check the tester tied to no bug still belongs with the failures.
      rows.push(
        '| | _Failed checks with no bug named_ | | |',
        ...unexplained.map(checkRow),
      );
    }
  }
  rows.push(...checkSection('Blocked checks', blocked));
  rows.push(...checkSection('Passed checks', passed));
  if (rows.length) {
    lines.push(
      '',
      '| Result | Bug or check | Platform link | JSON link |',
      '| --- | --- | --- | --- |',
      ...rows,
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
  const agentUrl = safeUrl(state.agentReportUrl);
  if (agentUrl) {
    lines.push(
      '',
      `Coding agents: the [report as JSON](${agentUrl}) and the JSON links ` +
        'open without a login, for 30 days.',
    );
  }
  return lines.join('\n');
}

const MAX_BUGS = 10;
const MAX_CHECKS = 15;

type Check = FeatureTestState['checks'][number];

/**
 * The checks, by where the comment lists them. A failed check goes under the
 * bug that explains it: the bug that names it, else a bug citing the same
 * screenshot. One no bug explains is listed after the bugs. The rest are
 * passed, or blocked: anything else without a result for the feature
 * (blocked, aborted, not_run).
 */
function sortChecks(state: FeatureTestState): {
  byBug: Check[][];
  unexplained: Check[];
  blocked: Check[];
  passed: Check[];
} {
  const byBug: Check[][] = state.bugs.map(() => []);
  const unexplained: Check[] = [];
  const blocked: Check[] = [];
  const passed: Check[] = [];
  state.checks.forEach((check, index) => {
    const result = check.result.toLowerCase();
    if (result.startsWith('pass')) return passed.push(check);
    if (!result.startsWith('fail')) return blocked.push(check);
    let owner = state.bugs.findIndex((bug) => bug.check === index + 1);
    if (owner === -1 && check.shot > 0) {
      owner = state.bugs.findIndex(
        (bug) => bug.check === 0 && bug.shot === check.shot,
      );
    }
    return (byBug[owner] ?? unexplained).push(check);
  });
  return { byBug, unexplained, blocked, passed };
}

function checkRow(check: Check): string {
  return `| ${cell(check.result || '-')} | ${cell(check.expectation)} | ${linkCells(check)} |`;
}

/** The row that opens a section of the table. */
function sectionRow(title: string, count: number): string {
  return `| | **${title} (${count})** | | |`;
}

/** One section of checks as table rows; nothing when it has none. */
function checkSection(title: string, checks: Check[]): string[] {
  if (!checks.length) return [];
  const rows = [
    sectionRow(title, checks.length),
    ...checks.slice(0, MAX_CHECKS).map(checkRow),
  ];
  if (checks.length > MAX_CHECKS)
    rows.push(`| ... | and ${checks.length - MAX_CHECKS} more | | |`);
  return rows;
}

/**
 * The two link cells of one bug or check: the report in the web app, opened
 * on it, and the same place as JSON for a coding agent. A cell is empty when
 * the API sent no such link.
 */
function linkCells(item: {
  reportUrl: string;
  agentReportUrl: string;
}): string {
  const report = safeUrl(item.reportUrl);
  const agent = safeUrl(item.agentReportUrl);
  return `${report ? `[Open](${report})` : ''} | ${agent ? `[JSON](${agent})` : ''}`;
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
