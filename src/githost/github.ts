import { PlatformError } from '../errors.js';
import type { CommitState, GitHost, PullRequest } from './port.js';

/** GitHost over the GitHub REST API, with the built-in fetch. */
export class GitHubHost implements GitHost {
  constructor(
    private readonly token: string,
    private readonly apiUrl = 'https://api.github.com',
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(this.apiUrl + path, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.token}`,
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const code =
        res.status === 404 ? 'not_found' : res.status === 409 ? 'conflict' : 'github_error';
      throw new PlatformError(
        code,
        `GitHub ${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`,
      );
    }
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }

  async openPullRequest(input: {
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
  }) {
    const pr = await this.req<{ number: number; html_url: string }>(
      'POST',
      `/repos/${input.repo}/pulls`,
      {
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
      },
    );
    return { number: pr.number, url: pr.html_url };
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequest> {
    const pr = await this.req<{
      number: number;
      html_url: string;
      state: 'open' | 'closed';
      merged: boolean;
      head: { ref: string; sha: string };
      base: { ref: string };
    }>('GET', `/repos/${repo}/pulls/${number}`);
    return {
      number: pr.number,
      url: pr.html_url,
      state: pr.merged ? 'merged' : pr.state,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      baseRef: pr.base.ref,
    };
  }

  async listChangedFiles(repo: string, number: number): Promise<string[]> {
    const files: string[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.req<{ filename: string; previous_filename?: string }[]>(
        'GET',
        `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      for (const f of batch) {
        files.push(f.filename);
        if (f.previous_filename) files.push(f.previous_filename);
      }
      if (batch.length < 100) break;
    }
    return files;
  }

  async setCommitStatus(
    repo: string,
    sha: string,
    status: { context: string; state: CommitState; description: string },
  ) {
    await this.req('POST', `/repos/${repo}/statuses/${sha}`, status);
  }

  async mergePullRequest(repo: string, number: number, input: { sha: string; title: string }) {
    const r = await this.req<{ sha: string; merged: boolean }>(
      'PUT',
      `/repos/${repo}/pulls/${number}/merge`,
      {
        merge_method: 'squash',
        sha: input.sha,
        commit_title: input.title,
      },
    );
    if (!r.merged) throw new PlatformError('merge_failed', `pull request ${number} was not merged`);
    return { sha: r.sha };
  }
}
