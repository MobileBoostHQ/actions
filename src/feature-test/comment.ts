import { HttpClient } from '@actions/http-client';
import { logger } from '../lib/logger';

/**
 * One comment on the pull request, created when the test starts and edited
 * when it ends. Best effort: a comment that cannot be posted (no token, no
 * `pull-requests: write`, a fork) is a warning, never a failed step; the job
 * summary still has the result.
 */
export class PullRequestComment {
  private id: number | undefined;
  private readonly http = new HttpClient('mobileboost-actions');

  constructor(
    private readonly token: string,
    private readonly repo: string,
    private readonly number: number,
    private readonly apiUrl = 'https://api.github.com',
  ) {}

  async write(body: string): Promise<void> {
    const base = this.apiUrl.replace(/\/+$/, '');
    const url =
      this.id === undefined
        ? `${base}/repos/${this.repo}/issues/${this.number}/comments`
        : `${base}/repos/${this.repo}/issues/comments/${this.id}`;
    try {
      const res = await this.http.request(
        this.id === undefined ? 'POST' : 'PATCH',
        url,
        JSON.stringify({ body }),
        {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      );
      const status = res.message.statusCode ?? 0;
      const text = await res.readBody();
      if (status < 200 || status >= 300) {
        logger.warning(
          `Could not comment on pull request #${this.number} (${status}). ` +
            'Give the job `permissions: pull-requests: write`, or leave out `github-token`.',
        );
        return;
      }
      if (this.id === undefined) {
        const parsed = JSON.parse(text) as { id?: unknown };
        if (typeof parsed.id === 'number') this.id = parsed.id;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warning(
        `Could not comment on pull request #${this.number}: ${reason}`,
      );
    }
  }
}
