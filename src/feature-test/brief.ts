import * as fs from 'fs';

/**
 * What the action knows about the pull request it runs for, read from the
 * event payload GitHub writes to GITHUB_EVENT_PATH. `pull_request` events
 * carry it under `pull_request`; `issue_comment` events on a pull request
 * carry the same title and body under `issue`, plus the comment itself.
 */
export interface PullRequestContext {
  number: number;
  title: string;
  body: string;
  url: string;
  /** The comment that triggered the run, for `issue_comment` events. */
  comment?: string;
}

export function readPullRequest(
  env: NodeJS.ProcessEnv = process.env,
): PullRequestContext | undefined {
  const path = env.GITHUB_EVENT_PATH;
  if (!path || !fs.existsSync(path)) return undefined;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(fs.readFileSync(path, 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
  const pr = asObject(event['pull_request']);
  const issue = asObject(event['issue']);
  // An issue_comment on a plain issue (not a pull request) has no PR to test.
  const source = pr ?? (issue && issue['pull_request'] ? issue : undefined);
  if (!source) return undefined;
  const context: PullRequestContext = {
    number: typeof source['number'] === 'number' ? source['number'] : 0,
    title: asString(source['title']),
    body: asString(source['body']),
    url: asString(source['html_url']),
  };
  const comment = asString(asObject(event['comment'])?.['body']);
  if (comment) context.comment = comment;
  return context;
}

/**
 * Whether the event says the repository is private. Anything else, a public
 * repository or an event that does not say, counts as public.
 */
export function isPrivateRepository(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const path = env.GITHUB_EVENT_PATH;
  if (!path || !fs.existsSync(path)) return false;
  try {
    const event = JSON.parse(fs.readFileSync(path, 'utf8')) as Record<
      string,
      unknown
    >;
    return asObject(event['repository'])?.['private'] === true;
  } catch {
    return false;
  }
}

/** The command a comment starts a feature test with. */
export const COMMAND = '/mobileboost test';

/**
 * Whatever follows the command on its line: "/mobileboost test the empty
 * state too" asks the tester to cover the empty state too. Empty when the
 * comment is just the command, or does not contain it.
 */
export function commandNotes(comment: string | undefined): string {
  if (!comment) return '';
  for (const line of comment.split(/\r?\n/)) {
    const trimmed = line.trim();
    // The command as a whole word: "/mobileboost testing" is not it.
    const rest = trimmed.slice(COMMAND.length);
    if (
      trimmed.toLowerCase().startsWith(COMMAND) &&
      (rest === '' || /^\s/.test(rest))
    ) {
      return rest.trim();
    }
  }
  return '';
}

export interface BriefInputs {
  description: string;
  title: string;
  testPlan: string;
  context: string;
}

/**
 * The brief the tester gets. Explicit inputs win; otherwise the pull request
 * describes the change, which is what a reviewer reads too. The PR's link
 * always goes into the context, so the report leads back to it.
 */
export function buildBrief(
  inputs: BriefInputs,
  pr: PullRequestContext | undefined,
): BriefInputs {
  const description =
    inputs.description.trim() ||
    (pr
      ? clip(
          [pr.title, pr.body]
            .map((s) => s.trim())
            .filter(Boolean)
            .join('\n\n'),
          pr.url,
        )
      : '');
  const notes = commandNotes(pr?.comment);
  const testPlan = [inputs.testPlan.trim(), notes ? `Also: ${notes}` : '']
    .filter(Boolean)
    .join('\n\n');
  const context = [
    inputs.context.trim(),
    pr && pr.url ? `Pull request: ${pr.url}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return {
    description,
    title: inputs.title.trim() || (pr?.title.trim() ?? ''),
    testPlan,
    context,
  };
}

/** The API refuses a description longer than this. */
export const MAX_DESCRIPTION_CHARS = 8000;

/**
 * A PR body can be far longer than a brief may be (release notes, checklists).
 * Keep its start, which is where people describe the change, and say where the
 * rest is; a description the user wrote is left for the API to refuse.
 */
export function clip(text: string, url: string): string {
  if (text.length <= MAX_DESCRIPTION_CHARS) return text;
  const note = `\n\n[The pull request description goes on: ${url || 'see the pull request'}]`;
  return text.slice(0, MAX_DESCRIPTION_CHARS - note.length).trimEnd() + note;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
