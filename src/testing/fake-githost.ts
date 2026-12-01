import { PlatformError } from '../errors.js';
import type { CommitState, GitHost, PullRequest } from '../githost/port.js';

export interface FakePr extends PullRequest {
  repo: string;
  title: string;
  body: string;
  files: string[];
}

/** In-memory GitHost holding pull requests, commit statuses and merges. */
export class FakeGitHost implements GitHost {
  readonly prs: FakePr[] = [];
  readonly statuses: {
    repo: string;
    sha: string;
    context: string;
    state: CommitState;
    description: string;
  }[] = [];
  readonly merges: { repo: string; number: number; sha: string; mergeSha: string }[] = [];
  /** Optional hook to supply the head SHA of a branch when a pull request is opened. */
  private readonly dynamic: boolean;
  constructor(
    private readonly headOf: (repo: string, ref: string) => string = () => 'fakesha',
    /** Optional: the files a pull request changes, from its branches (as GitHub computes them). */
    private readonly filesOf?: (repo: string, base: string, head: string) => string[],
  ) {
    // With a resolver, a pull request's head SHA follows its branch, as on GitHub.
    this.dynamic = headOf.length > 0;
  }

  async openPullRequest(input: {
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
  }) {
    if (
      this.prs.some((p) => p.repo === input.repo && p.headRef === input.head && p.state === 'open')
    )
      throw new PlatformError('conflict', 'a pull request already exists for this branch');
    const number = this.prs.length + 1;
    this.prs.push({
      number,
      url: `https://github.test/${input.repo}/pull/${number}`,
      state: 'open',
      headRef: input.head,
      headSha: this.headOf(input.repo, input.head),
      baseRef: input.base,
      repo: input.repo,
      title: input.title,
      body: input.body,
      files: [],
    });
    return { number, url: this.prs[number - 1].url };
  }

  private find(repo: string, number: number): FakePr {
    const pr = this.prs.find((p) => p.repo === repo && p.number === number);
    if (!pr) throw new PlatformError('not_found', `no pull request ${repo}#${number}`);
    return pr;
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequest> {
    const pr = this.find(repo, number);
    if (this.dynamic && pr.state === 'open') pr.headSha = this.headOf(repo, pr.headRef);
    const { number: n, url, state, headRef, headSha, baseRef } = pr;
    return { number: n, url, state, headRef, headSha, baseRef };
  }

  async listChangedFiles(repo: string, number: number): Promise<string[]> {
    const pr = this.find(repo, number);
    if (this.filesOf && !pr.files.length) return this.filesOf(repo, pr.baseRef, pr.headRef);
    return [...pr.files];
  }

  async setCommitStatus(
    repo: string,
    sha: string,
    status: { context: string; state: CommitState; description: string },
  ) {
    this.statuses.push({ repo, sha, ...status });
  }

  async mergePullRequest(repo: string, number: number, input: { sha: string; title: string }) {
    const pr = this.find(repo, number);
    if (this.dynamic && pr.state === 'open') pr.headSha = this.headOf(repo, pr.headRef);
    if (pr.state !== 'open') throw new PlatformError('conflict', 'pull request is not open');
    if (pr.headSha !== input.sha) throw new PlatformError('conflict', 'head moved');
    pr.state = 'merged';
    const mergeSha = `merge-${repo}-${number}`;
    this.merges.push({ repo, number, sha: input.sha, mergeSha });
    return { sha: mergeSha };
  }
}
