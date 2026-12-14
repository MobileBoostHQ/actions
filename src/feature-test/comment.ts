import { HttpClient } from '@actions/http-client';
import { logger } from '../lib/logger';
import { COMMENT_MARKER } from './report';

const HEADERS_ACCEPT = 'application/vnd.github+json';
// Enough for a busy pull request; past this the action posts a new comment.
const MAX_PAGES = 10;

/**
 * The action's one comment on the pull request: found again by its marker on a
 * re-run, created when the test starts and edited when it ends. Best effort: a
 * comment that cannot be posted (no `pull-requests: write`, a fork) is a
 * warning, never a failed step; the job summary still has the result.
 */
export class PullRequestComment {
  private id: number | undefined;
  private looked = false;
  private readonly http = new HttpClient('mobileboost-actions');
  private readonly base: string;

  constructor(
    private readonly token: string,
    private readonly repo: string,
    private readonly number: number,
    apiUrl = 'https://api.github.com',
  ) {
    this.base = apiUrl.replace(/\/+$/, '');
  }

  async write(body: string): Promise<void> {
    try {
      if (!this.looked) {
        this.looked = true;
        this.id = await this.findOwn();
      }
      if (this.id !== undefined) {
        const status = await this.send(
          'PATCH',
          `${this.base}/repos/${this.repo}/issues/comments/${this.id}`,
          body,
        );
        if (status.ok) return;
        // Gone or not ours to edit: post a fresh one.
        this.id = undefined;
      }
      const posted = await this.send(
        'POST',
        `${this.base}/repos/${this.repo}/issues/${this.number}/comments`,
        body,
      );
      if (!posted.ok) {
        logger.warning(
          `Could not comment on pull request #${this.number} (${posted.code}). ` +
            'Give the job `permissions: pull-requests: write`, or leave out `github-token`.',
        );
        return;
      }
      const parsed = JSON.parse(posted.text) as { id?: unknown };
      if (typeof parsed.id === 'number') this.id = parsed.id;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warning(
        `Could not comment on pull request #${this.number}: ${reason}`,
      );
    }
  }

  /**
   * The newest comment this token's own account left with the marker: a bot
   * (this action as github-actions, or a GitHub App), or with a personal
   * access token the person it belongs to. Anyone else's comment quoting the
   * marker is never taken over.
   */
  private async findOwn(): Promise<number | undefined> {
    let found: number | undefined;
    // Asked for once, and only when a person's comment carries the marker.
    let self: string | null | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await this.http.get(
        `${this.base}/repos/${this.repo}/issues/${this.number}/comments?per_page=100&page=${page}`,
        this.headers(),
      );
      const code = res.message.statusCode ?? 0;
      const text = await res.readBody();
      if (code < 200 || code >= 300) return found;
      const comments = JSON.parse(text) as {
        id?: unknown;
        body?: unknown;
        user?: { type?: unknown; login?: unknown };
      }[];
      if (!Array.isArray(comments)) return found;
      for (const c of comments) {
        if (
          typeof c.id !== 'number' ||
          typeof c.body !== 'string' ||
          !c.body.startsWith(COMMENT_MARKER)
        ) {
          continue;
        }
        if (c.user?.type === 'Bot') {
          found = c.id;
          continue;
        }
        if (self === undefined) self = await this.ownLogin();
        if (self && c.user?.login === self) found = c.id;
      }
      if (comments.length < 100) return found;
    }
    return found;
  }

  /**
   * The account a personal access token acts as. GITHUB_TOKEN and GitHub App
   * tokens cannot read /user (403): they comment as a bot, matched above.
   */
  private async ownLogin(): Promise<string | null> {
    try {
      const res = await this.http.get(`${this.base}/user`, this.headers());
      const code = res.message.statusCode ?? 0;
      const text = await res.readBody();
      if (code < 200 || code >= 300) return null;
      const login = (JSON.parse(text) as { login?: unknown }).login;
      return typeof login === 'string' && login ? login : null;
    } catch {
      return null;
    }
  }

  private async send(
    method: 'POST' | 'PATCH',
    url: string,
    body: string,
  ): Promise<{ ok: boolean; code: number; text: string }> {
    const res = await this.http.request(method, url, JSON.stringify({ body }), {
      ...this.headers(),
      'Content-Type': 'application/json',
    });
    const code = res.message.statusCode ?? 0;
    const text = await res.readBody();
    return { ok: code >= 200 && code < 300, code, text };
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: HEADERS_ACCEPT,
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }
}
