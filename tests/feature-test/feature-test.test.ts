import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nock from 'nock';
import { createClient } from '../../src/lib/client';
import { ApiError } from '../../src/lib/errors';
import { FeatureTestState } from '../../src/lib/types';
import {
  buildBrief,
  clip,
  commandNotes,
  MAX_DESCRIPTION_CHARS,
  readPullRequest,
} from '../../src/feature-test/brief';
import { PullRequestComment } from '../../src/feature-test/comment';
import {
  MIN_READ_INTERVAL_MS,
  NOT_FOUND_GRACE_MS,
  waitFor,
} from '../../src/feature-test/poll';
import {
  COMMENT_MARKER,
  failedMarkdown,
  failOnOf,
  isFinished,
  outcomeOf,
  resultMarkdown,
} from '../../src/feature-test/report';

const BASE = 'https://api.test.local';
const GH = 'https://gh.test.local';
const noPause = (): Promise<void> => Promise.resolve();
const KEY = 'mb_live_testkey';

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());
afterAll(() => nock.enableNetConnect());

/** A bug or check from an API that hands out no links. */
const NO_LINKS = { reportUrl: '', agentReportUrl: '', check: 0, shot: 0 };

function state(partial: Partial<FeatureTestState>): FeatureTestState {
  return {
    featureTestId: 'ft1',
    status: 'testing',
    feature: 'Kit search',
    reportUrl: 'https://platform.mobileboost.io/reports/ft1/e1',
    agentReportUrl: '',
    verdict: '',
    summary: '',
    device: '',
    elapsedSeconds: 0,
    error: '',
    checks: [],
    bugs: [],
    questions: [],
    timeLimitMinutes: 0,
    ...partial,
  };
}

function eventFile(event: unknown): string {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'ev-')),
    'event.json',
  );
  fs.writeFileSync(file, JSON.stringify(event));
  return file;
}

describe('the pull request as a brief', () => {
  it('reads a pull_request event', () => {
    const pr = readPullRequest({
      GITHUB_EVENT_PATH: eventFile({
        pull_request: {
          number: 7,
          title: 'Kit search',
          body: 'Filter kits by name.',
          html_url: 'https://github.com/o/r/pull/7',
        },
      }),
    });
    expect(pr).toEqual({
      number: 7,
      title: 'Kit search',
      body: 'Filter kits by name.',
      url: 'https://github.com/o/r/pull/7',
    });
  });

  it('reads an issue_comment on a pull request, with the comment', () => {
    const pr = readPullRequest({
      GITHUB_EVENT_PATH: eventFile({
        issue: {
          number: 7,
          title: 'Kit search',
          body: null,
          html_url: 'https://github.com/o/r/pull/7',
          pull_request: { url: 'x' },
        },
        comment: { body: '/mobileboost test the empty list too' },
      }),
    });
    expect(pr?.number).toBe(7);
    expect(pr?.body).toBe('');
    expect(pr?.comment).toBe('/mobileboost test the empty list too');
  });

  it('ignores a comment on a plain issue', () => {
    expect(
      readPullRequest({
        GITHUB_EVENT_PATH: eventFile({
          issue: { number: 3, title: 'Bug' },
          comment: { body: 'x' },
        }),
      }),
    ).toBeUndefined();
  });

  it('takes the notes after the command, on any line', () => {
    expect(commandNotes('/mobileboost test')).toBe('');
    expect(
      commandNotes('LGTM\n/MobileBoost test   the empty list too\nthanks'),
    ).toBe('the empty list too');
    expect(commandNotes('no command here')).toBe('');
  });

  it('builds the brief from the PR unless inputs say otherwise', () => {
    const pr = {
      number: 7,
      title: 'Kit search',
      body: 'Filter kits by name.',
      url: 'https://github.com/o/r/pull/7',
      comment: '/mobileboost test empty list',
    };
    expect(
      buildBrief(
        {
          description: '',
          title: '',
          testPlan: 'Search for "drill"',
          context: '',
        },
        pr,
      ),
    ).toEqual({
      description: 'Kit search\n\nFilter kits by name.',
      title: 'Kit search',
      testPlan: 'Search for "drill"\n\nAlso: empty list',
      context: 'Pull request: https://github.com/o/r/pull/7',
    });
    expect(
      buildBrief(
        {
          description: 'Mine',
          title: 'T',
          testPlan: '',
          context: 'demo account',
        },
        pr,
      ),
    ).toMatchObject({
      description: 'Mine',
      title: 'T',
      context: 'demo account\n\nPull request: https://github.com/o/r/pull/7',
    });
    expect(
      buildBrief(
        { description: '', title: '', testPlan: '', context: '' },
        undefined,
      ).description,
    ).toBe('');
  });
});

describe('the API calls', () => {
  it('starts a test with only the fields that were set', async () => {
    let sent: unknown;
    nock(BASE, { reqheaders: { authorization: `Bearer ${KEY}` } })
      .post('/feature-tests', (body) => {
        sent = body;
        return true;
      })
      .reply(201, {
        featureTestId: 'ft1',
        status: 'queued',
        reportUrl: 'https://r/ft1',
      });
    const started = await createClient(KEY, BASE).startFeatureTest({
      description: 'Kit search',
      buildId: 'b1',
      context: '',
      usePhysicalDevice: false,
    });
    expect(sent).toEqual({
      description: 'Kit search',
      uploadId: 'b1',
      usePhysicalDevice: false,
    });
    expect(started).toMatchObject({
      featureTestId: 'ft1',
      status: 'queued',
      reportUrl: 'https://r/ft1',
    });
  });

  it('never retries a start, so a lost answer cannot start a second test', async () => {
    const scope = nock(BASE)
      .post('/feature-tests')
      .reply(502, { detail: 'could not be dispatched' });
    await expect(
      createClient(KEY, BASE).startFeatureTest({ description: 'x' }),
    ).rejects.toThrow('502');
    expect(scope.isDone()).toBe(true);
  });

  it('reports a refused start with the API detail', async () => {
    nock(BASE)
      .post('/feature-tests')
      .reply(429, { detail: 'This organisation has used its 100 tests' });
    const err: unknown = await createClient(KEY, BASE)
      .startFeatureTest({ description: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toContain('100 tests');
  });

  it('reads a test with a long poll and normalizes what the tester wrote', async () => {
    nock(BASE)
      .get('/feature-tests/ft1')
      .query({ waitSeconds: '40' })
      .reply(200, {
        featureTestId: 'ft1',
        status: 'completed',
        verdict: 'failed',
        summary: 'Search ignores case.',
        agentReportUrl: 'https://api/feature-tests/ft1/report.md?token=t',
        checks: [
          {
            expectation: 'Finds "Drill"',
            result: 'failed',
            reportUrl: 'https://app/reports/ft1/e1?check=1',
            agentReportUrl:
              'https://api/feature-tests/ft1/report.md?token=t&check=1',
          },
          null,
          'junk',
        ],
        bugs: [{ title: 'Lowercase search finds nothing', severity: 'major' }],
        asked: [{ questionId: 'q1', question: 'Which account?' }],
      });
    const got = await createClient(KEY, BASE).getFeatureTest('ft1', 40);
    expect(got.verdict).toBe('failed');
    expect(got.agentReportUrl).toBe(
      'https://api/feature-tests/ft1/report.md?token=t',
    );
    expect(got.checks).toEqual([
      {
        expectation: 'Finds "Drill"',
        result: 'failed',
        shot: 0,
        reportUrl: 'https://app/reports/ft1/e1?check=1',
        agentReportUrl:
          'https://api/feature-tests/ft1/report.md?token=t&check=1',
      },
    ]);
    // An API from before the links: none, and the comment simply has none.
    expect(got.bugs[0]).toEqual({
      title: 'Lowercase search finds nothing',
      severity: 'major',
      scope: '',
      check: 0,
      shot: 0,
      reportUrl: '',
      agentReportUrl: '',
    });
    expect(got.questions).toEqual([{ question: 'Which account?', answer: '' }]);
  });
});

describe('waiting and outcomes', () => {
  it('waits until the test finishes', async () => {
    const seen = ['queued', 'testing', 'completed'];
    const asked: number[] = [];
    const result = await waitFor(
      (_id, wait) => {
        asked.push(wait ?? -1);
        return Promise.resolve(
          state({ status: seen.shift() ?? 'completed', verdict: 'passed' }),
        );
      },
      'ft1',
      60 * 60_000,
      Date.now,
      noPause,
    );
    expect(result.timedOut).toBe(false);
    expect(result.state.status).toBe('completed');
    expect(asked).toEqual([40, 40, 40]);
  });

  it('stops at the budget and says so', async () => {
    let clock = 0;
    const result = await waitFor(
      () => {
        clock += 50_000;
        return Promise.resolve(state({ status: 'testing' }));
      },
      'ft1',
      100_000,
      () => clock,
      noPause,
    );
    expect(result.timedOut).toBe(true);
  });

  it('names the outcome the fail-on input matches', () => {
    expect(
      outcomeOf(state({ status: 'completed', verdict: 'failed' }), false),
    ).toBe('failed');
    expect(outcomeOf(state({ status: 'completed', verdict: '' }), false)).toBe(
      'inconclusive',
    );
    expect(outcomeOf(state({ status: 'error' }), false)).toBe('error');
    expect(outcomeOf(state({ status: 'testing' }), true)).toBe('timeout');
    expect(isFinished('incomplete')).toBe(true);
    expect(isFinished('waiting_for_answer')).toBe(false);
  });
});

describe('the report', () => {
  it('shows the verdict, bugs, checks and questions with the link, and no summary', () => {
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'failed',
        summary: 'Search ignores case.',
        device: 'Pixel 9 15',
        elapsedSeconds: 754,
        bugs: [
          {
            title: 'Lowercase search finds nothing',
            severity: 'major',
            scope: 'feature',
            ...NO_LINKS,
          },
        ],
        checks: [
          { expectation: 'Finds | "Drill"', result: 'failed', ...NO_LINKS },
        ],
        questions: [
          { question: 'Which account?', answer: '' },
          { question: 'Old?', answer: 'Yes' },
        ],
      }),
      'failed',
    );
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain('❌ **Failed** on Pixel 9 15 in 12m 34s');
    expect(md).not.toContain('Search ignores case.');
    expect(md).toContain('**Bugs derived from failed checks (1)**');
    expect(md).toContain(
      '| | Bug and its failed checks | Platform link | JSON link |',
    );
    expect(md).toContain(
      '| **Bug** | **Lowercase search finds nothing** _(major)_ |  |  |',
    );
    // The bug names no check, so the failed one is listed after the bugs.
    expect(md).toContain(
      '| | **Failed checks with no bug named** | | |\n' +
        '| failed | Finds \\| "Drill" |  |  |',
    );
    expect(md).toContain('**Questions asked during testing**');
    // An open question is only listed: nothing says nobody answered it.
    expect(md).toContain('- Which account?\n- Old?');
    expect(md).not.toContain('Not answered');
    expect(md).toContain('- Old?\n  - Answer: Yes');
    expect(md).toContain('(https://platform.mobileboost.io/reports/ft1/e1)');
    expect(md).not.toContain('Coding agents');
  });

  it('links every bug and check to the report, for a person and for an agent', () => {
    const agent =
      'https://api.mobileboost.io/feature-tests/ft1/report.json?token=t';
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'failed',
        agentReportUrl: agent,
        bugs: [
          {
            title: 'Lowercase search finds nothing',
            severity: 'major',
            scope: 'feature',
            check: 1,
            shot: 0,
            reportUrl: 'https://platform.mobileboost.io/reports/ft1/e1?bug=1',
            agentReportUrl: `${agent}&bug=1`,
          },
        ],
        checks: [
          {
            expectation: 'Finds "Drill"',
            result: 'fail',
            shot: 0,
            reportUrl: 'https://platform.mobileboost.io/reports/ft1/e1?check=1',
            agentReportUrl: `${agent}&check=1`,
          },
        ],
      }),
      'failed',
    );
    expect(md).toContain(
      '| **Bug** | **Lowercase search finds nothing** _(major)_ | ' +
        '[Open](https://platform.mobileboost.io/reports/ft1/e1?bug=1) | ' +
        `[JSON](${agent}&bug=1) |\n` +
        '| fail | Finds "Drill" | ' +
        '[Open](https://platform.mobileboost.io/reports/ft1/e1?check=1) | ' +
        `[JSON](${agent}&check=1) |`,
    );
    expect(md).toContain(`the [report as JSON](${agent})`);
  });

  it('lists each bug with its failed checks, then blocked, then passed', () => {
    const check = (
      expectation: string,
      result: string,
      shot = 0,
    ): FeatureTestState['checks'][number] => ({
      expectation,
      result,
      ...NO_LINKS,
      shot,
    });
    const bug = (
      title: string,
      severity: string,
      where: object,
    ): FeatureTestState['bugs'][number] => ({
      title,
      severity,
      scope: 'feature',
      ...NO_LINKS,
      ...where,
    });
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'failed',
        bugs: [
          bug('Named', 'major', { check: 2 }),
          bug('By shot', '', { shot: 7 }),
          bug('Outside', 'minor', { scope: 'outside' }),
        ],
        checks: [
          check('opens', 'pass'),
          check('saves', 'fail'),
          check('rotates', 'blocked'),
          check('syncs', 'fail', 7),
          check('exports', 'fail'),
          check('prints', 'not_run'),
        ],
      }),
      'failed',
    );
    const rows = md
      .split('\n')
      .filter((row) => row.startsWith('|') || row.startsWith('**'));
    expect(rows).toEqual([
      '**Bugs derived from failed checks (3)**',
      '| | Bug and its failed checks | Platform link | JSON link |',
      '| --- | --- | --- | --- |',
      '| **Bug** | **Named** _(major)_ |  |  |',
      '| fail | saves |  |  |',
      '| **Bug** | **By shot** |  |  |',
      '| fail | syncs |  |  |',
      '| **Bug** | **Outside** _(minor)_ |  |  |',
      '| | **Failed checks with no bug named** | | |',
      '| fail | exports |  |  |',
      '**Blocked checks (2)**',
      '| Result | Expectation | Platform link | JSON link |',
      '| --- | --- | --- | --- |',
      '| blocked | rotates |  |  |',
      '| not_run | prints |  |  |',
      '**Passed checks (1)**',
      '| Result | Expectation | Platform link | JSON link |',
      '| --- | --- | --- | --- |',
      '| pass | opens |  |  |',
    ]);
  });

  it('drops a link that could break out of the comment', () => {
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'failed',
        agentReportUrl: 'javascript:alert(1)',
        checks: [
          {
            expectation: 'x',
            result: 'fail',
            shot: 0,
            reportUrl: 'https://a.example/r) | [evil](https://evil.example',
            agentReportUrl: 'https://a.example/ok',
          },
        ],
      }),
      'failed',
    );
    expect(md).toContain('| fail | x |  | [JSON](https://a.example/ok) |');
    expect(md).not.toContain('evil');
    expect(md).not.toContain('javascript:');
  });

  it('keeps what the tester wrote from mentioning people or opening HTML', () => {
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'passed',
        questions: [{ question: 'Ping @octocat <img src=x>', answer: '' }],
      }),
      'passed',
    );
    expect(md).not.toContain('@octocat');
    expect(md).toContain('&lt;img src=x&gt;');
  });
});

describe('review fixes', () => {
  it('waits between reads the server answers at once', async () => {
    let clock = 0;
    const pauses: number[] = [];
    const seen = ['waiting_for_answer', 'waiting_for_answer', 'completed'];
    await waitFor(
      () => {
        clock += 200; // answered at once: a fresh question is open
        return Promise.resolve(state({ status: seen.shift() ?? 'completed' }));
      },
      'ft1',
      60 * 60_000,
      () => clock,
      (ms) => {
        pauses.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    );
    expect(pauses).toEqual([
      MIN_READ_INTERVAL_MS - 200,
      MIN_READ_INTERVAL_MS - 200,
    ]);
  });

  it('does not pause after a read the server held', async () => {
    let clock = 0;
    const pauses: number[] = [];
    const seen = ['testing', 'completed'];
    await waitFor(
      () => {
        clock += 40_000;
        return Promise.resolve(state({ status: seen.shift() ?? 'completed' }));
      },
      'ft1',
      60 * 60_000,
      () => clock,
      (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    );
    expect(pauses).toEqual([]);
  });

  it('shows the open questions a blocked report ends on', async () => {
    nock(BASE)
      .get('/feature-tests/ft1')
      .query(true)
      .reply(200, {
        status: 'completed',
        verdict: 'blocked',
        asked: [
          { questionId: 'q1', question: 'Which account?', answer: 'demo' },
        ],
        questions: ['Which account?', 'Is the beta flag on?', 3],
      });
    const got = await createClient(KEY, BASE).getFeatureTest('ft1');
    expect(got.questions).toEqual([
      { question: 'Which account?', answer: 'demo' },
      { question: 'Is the beta flag on?', answer: '' },
    ]);
    expect(resultMarkdown(got, 'blocked')).toContain('- Is the beta flag on?');
  });

  it('clips a long PR body to what the API takes and says where the rest is', () => {
    const body = 'x'.repeat(20_000);
    const clipped = clip(`Title\n\n${body}`, 'https://github.com/o/r/pull/7');
    expect(clipped.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(clipped.startsWith('Title\n\nxxx')).toBe(true);
    expect(clipped).toContain('https://github.com/o/r/pull/7');
    expect(clip('short', 'u')).toBe('short');
    const brief = buildBrief(
      { description: '', title: '', testPlan: '', context: '' },
      { number: 7, title: 'T', body, url: 'https://github.com/o/r/pull/7' },
    );
    expect(brief.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
  });

  it('keeps tester text from becoming links, images, references or extra lines', () => {
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'failed',
        questions: [
          {
            question:
              'See [the fix](https://evil.example) and ![x](https://evil.example/p.png)',
            answer: '',
          },
        ],
        bugs: [
          {
            title: 'Crash\n# Heading\nfixed in octo/repo#12',
            severity: 'major',
            scope: '',
            ...NO_LINKS,
          },
        ],
        checks: [{ expectation: 'x', result: 'pass | injected', ...NO_LINKS }],
      }),
      'failed',
    );
    expect(md).not.toContain('[the fix](');
    expect(md).toContain('\\[the fix\\]\\(https:\u200b//evil.example\\)');
    expect(md).not.toContain('![x]');
    expect(md).toContain(
      '| **Bug** | **Crash #\u200b Heading fixed in octo/repo#\u200b12** _(major)_ |  |  |',
    );
    expect(md).toContain('| pass \\| injected | x |  |  |');
  });

  it('says on the PR when the action stopped before the result', () => {
    const md = failedMarkdown(
      'Kit search',
      'https://r/ft1',
      'Request failed (502)',
    );
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain('stopped before the result: Request failed \\(502\\)');
    expect(md).toContain('[Open the report](https://r/ft1)');
  });

  it('edits its own earlier comment instead of posting another', async () => {
    let patched: unknown;
    nock(GH)
      .get('/repos/o/r/issues/7/comments')
      .query({ per_page: '100', page: '1' })
      .reply(200, [
        { id: 1, body: `${COMMENT_MARKER}\nold`, user: { type: 'Bot' } },
        { id: 2, body: `> ${COMMENT_MARKER} quoted`, user: { type: 'User' } },
        {
          id: 3,
          body: `${COMMENT_MARKER}\nby a person`,
          user: { type: 'User' },
        },
      ])
      .patch('/repos/o/r/issues/comments/1', (b: { body: string }) => {
        patched = b.body;
        return true;
      })
      .reply(200, { id: 1 });
    await new PullRequestComment('t', 'o/r', 7, GH).write('new body');
    expect(patched).toBe('new body');
    expect(nock.isDone()).toBe(true);
  });

  it('posts a new comment when there is none, then edits that one', async () => {
    const bodies: string[] = [];
    nock(GH)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [])
      .post('/repos/o/r/issues/7/comments', (b: { body: string }) => {
        bodies.push(b.body);
        return true;
      })
      .reply(201, { id: 42 })
      .patch('/repos/o/r/issues/comments/42', (b: { body: string }) => {
        bodies.push(b.body);
        return true;
      })
      .reply(200, { id: 42 });
    const comment = new PullRequestComment('t', 'o/r', 7, GH);
    await comment.write('started');
    await comment.write('result');
    expect(bodies).toEqual(['started', 'result']);
  });

  it('never fails the step when GitHub refuses the comment', async () => {
    nock(GH)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(403, { message: 'Resource not accessible by integration' })
      .post('/repos/o/r/issues/7/comments')
      .reply(403, { message: 'Resource not accessible by integration' });
    await expect(
      new PullRequestComment('t', 'o/r', 7, GH).write('x'),
    ).resolves.toBeUndefined();
  });
});

describe('a test read right after it started', () => {
  it('reads again while the record is not written yet', async () => {
    let clock = 0;
    let reads = 0;
    const result = await waitFor(
      () => {
        reads++;
        if (reads === 1) {
          return Promise.reject(
            new ApiError(404, 'Not found (404): Feature test not found'),
          );
        }
        return Promise.resolve(
          state({ status: 'completed', verdict: 'passed' }),
        );
      },
      'ft1',
      60 * 60_000,
      () => clock,
      (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    );
    expect(reads).toBe(2);
    expect(result.state.verdict).toBe('passed');
  });

  it('takes a late "not found" at its word', async () => {
    let clock = 0;
    await expect(
      waitFor(
        () => {
          clock += NOT_FOUND_GRACE_MS + 1;
          return Promise.reject(new ApiError(404, 'gone'));
        },
        'ft1',
        60 * 60_000,
        () => clock,
        noPause,
      ),
    ).rejects.toThrow('gone');
  });
});

describe('second review fixes', () => {
  it('lets fail-on be turned off', () => {
    expect(failOnOf('failed,error,incomplete')).toEqual([
      'failed',
      'error',
      'incomplete',
    ]);
    // Empty is the default, not "nothing": an unset variable keeps the gate.
    expect(failOnOf('')).toEqual(['failed', 'error', 'incomplete']);
    expect(failOnOf(' , ')).toEqual(['failed', 'error', 'incomplete']);
    expect(failOnOf('none')).toEqual([]);
    expect(failOnOf('Failed, TIMEOUT')).toEqual(['failed', 'timeout']);
    expect(() => failOnOf('broken')).toThrow('or none');
  });

  it('takes the command as a whole word only', () => {
    expect(commandNotes('/mobileboost testing foo')).toBe('');
    expect(commandNotes('/mobileboost test')).toBe('');
    expect(commandNotes('/mobileboost test\tthe empty list')).toBe(
      'the empty list',
    );
    expect(commandNotes('/MobileBoost Test offline too')).toBe('offline too');
  });

  it('gives up on a missing record when the budget is spent', async () => {
    let clock = 0;
    const pauses: number[] = [];
    await expect(
      waitFor(
        () => Promise.reject(new ApiError(404, 'not yet')),
        'ft1',
        25_000,
        () => clock,
        (ms) => {
          pauses.push(ms);
          clock += ms;
          return Promise.resolve();
        },
      ),
    ).rejects.toThrow('not yet');
    // Never past the budget: two full pauses, then what is left of it.
    expect(pauses).toEqual([MIN_READ_INTERVAL_MS, MIN_READ_INTERVAL_MS, 5_000]);
  });

  it('reports a timeout when the budget ends before the record shows', async () => {
    let clock = 0;
    const result = await waitFor(
      () => Promise.reject(new ApiError(404, 'not yet')),
      'ft1',
      0,
      () => clock,
      (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      state({ status: 'queued' }),
    );
    expect(result.timedOut).toBe(true);
    expect(result.state.status).toBe('queued');
  });

  it('reads the time limit a test was stopped at', async () => {
    nock(BASE)
      .get('/feature-tests/ft1')
      .query({ waitSeconds: '0' })
      .reply(200, {
        featureTestId: 'ft1',
        status: 'completed',
        verdict: 'inconclusive',
        timeLimit: { minutes: 45, aborted: 1, notRun: 2 },
      })
      .get('/feature-tests/ft2')
      .query({ waitSeconds: '0' })
      .reply(200, { featureTestId: 'ft2', status: 'completed' });
    const client = createClient(KEY, BASE);
    const cut = await client.getFeatureTest('ft1');
    expect(cut.timeLimitMinutes).toBe(45);
    expect((await client.getFeatureTest('ft2')).timeLimitMinutes).toBe(0);
    const md = resultMarkdown(cut, 'inconclusive');
    expect(md).toContain('Stopped at its 45-minute time limit');
    expect(resultMarkdown(state({}), 'passed')).not.toContain('time limit');
  });

  it('keeps addresses and GH references from becoming links', () => {
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'failed',
        questions: [
          {
            question:
              'See https://evil.example/x and www.evil.example, GH-12, ' +
              '_https://evil.example/y 1www.evil.example and octo/repo#7.',
            answer: '',
          },
        ],
      }),
      'failed',
    );
    expect(md).not.toContain('https://evil.example');
    expect(md).not.toContain('www.evil.example');
    expect(md).not.toContain('GH-12');
    expect(md).not.toMatch(/https?:\/\/evil/);
    expect(md).not.toContain('repo#7');
    expect(md).not.toContain('repo\\#7');
    expect(md).toContain('repo#\u200b7');
    expect(md).toContain('https:\u200b//evil.example/x');
    // The report link is the action's own and stays one.
    expect(md).toContain('](https://platform.mobileboost.io/reports/ft1/e1)');
  });

  it("finds its comment again when the token is a person's", async () => {
    let patched: unknown;
    nock(GH)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [
        {
          id: 3,
          body: `${COMMENT_MARKER}\nsomeone else`,
          user: { type: 'User', login: 'mallory' },
        },
        {
          id: 5,
          body: `${COMMENT_MARKER}\nmine`,
          user: { type: 'User', login: 'ci-user' },
        },
      ])
      .get('/user')
      .reply(200, { login: 'ci-user' })
      .patch('/repos/o/r/issues/comments/5', (b: { body: string }) => {
        patched = b.body;
        return true;
      })
      .reply(200, { id: 5 });
    await new PullRequestComment('pat', 'o/r', 7, GH).write('new body');
    expect(patched).toBe('new body');
    expect(nock.isDone()).toBe(true);
  });

  it("never takes over a person's comment with a token that is not theirs", async () => {
    let posted = false;
    nock(GH)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [
        {
          id: 3,
          body: `${COMMENT_MARKER}\nby a person`,
          user: { type: 'User', login: 'mallory' },
        },
      ])
      .get('/user')
      .reply(403, { message: 'Resource not accessible by integration' })
      .post('/repos/o/r/issues/7/comments', () => {
        posted = true;
        return true;
      })
      .reply(201, { id: 9 });
    await new PullRequestComment('t', 'o/r', 7, GH).write('x');
    expect(posted).toBe(true);
  });
});
