import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nock from 'nock';
import { createClient } from '../../src/lib/client';
import { ApiError } from '../../src/lib/errors';
import { FeatureTestState } from '../../src/lib/types';
import {
  buildBrief,
  commandNotes,
  readPullRequest,
} from '../../src/feature-test/brief';
import { waitFor } from '../../src/feature-test/poll';
import {
  COMMENT_MARKER,
  isFinished,
  outcomeOf,
  resultMarkdown,
} from '../../src/feature-test/report';

const BASE = 'https://api.test.local';
const KEY = 'mb_live_testkey';

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());
afterAll(() => nock.enableNetConnect());

function state(partial: Partial<FeatureTestState>): FeatureTestState {
  return {
    featureTestId: 'ft1',
    status: 'testing',
    feature: 'Kit search',
    reportUrl: 'https://platform.mobileboost.io/reports/ft1/e1',
    verdict: '',
    summary: '',
    device: '',
    elapsedSeconds: 0,
    error: '',
    checks: [],
    bugs: [],
    questions: [],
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
        checks: [
          { expectation: 'Finds "Drill"', result: 'failed' },
          null,
          'junk',
        ],
        bugs: [{ title: 'Lowercase search finds nothing', severity: 'major' }],
        asked: [{ questionId: 'q1', question: 'Which account?' }],
      });
    const got = await createClient(KEY, BASE).getFeatureTest('ft1', 40);
    expect(got.verdict).toBe('failed');
    expect(got.checks).toEqual([
      { expectation: 'Finds "Drill"', result: 'failed' },
    ]);
    expect(got.bugs[0]).toEqual({
      title: 'Lowercase search finds nothing',
      severity: 'major',
      scope: '',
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
  it('shows the verdict, bugs, checks and unanswered questions with the link', () => {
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
          },
        ],
        checks: [{ expectation: 'Finds | "Drill"', result: 'failed' }],
        questions: [
          { question: 'Which account?', answer: '' },
          { question: 'Old?', answer: 'Yes' },
        ],
      }),
      'failed',
    );
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain('❌ **Failed** on Pixel 9 15 in 12m 34s');
    expect(md).toContain('> Search ignores case.');
    expect(md).toContain('- Lowercase search finds nothing _(major)_');
    expect(md).toContain('| failed | Finds \\| "Drill" |');
    expect(md).toContain('- Which account?');
    expect(md).not.toContain('Old?');
    expect(md).toContain('(https://platform.mobileboost.io/reports/ft1/e1)');
  });

  it('keeps what the tester wrote from mentioning people or opening HTML', () => {
    const md = resultMarkdown(
      state({
        status: 'completed',
        verdict: 'passed',
        summary: 'Ping @octocat <img src=x>',
      }),
      'passed',
    );
    expect(md).not.toContain('@octocat');
    expect(md).toContain('&lt;img src=x&gt;');
  });
});
