export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  headRef: string;
  headSha: string;
  baseRef: string;
}

export type CommitState = 'pending' | 'success' | 'failure' | 'error';

/** `repo` is always `owner/name`. */
export interface GitHost {
  openPullRequest(input: {
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }>;
  getPullRequest(repo: string, number: number): Promise<PullRequest>;
  listChangedFiles(repo: string, number: number): Promise<string[]>;
  setCommitStatus(
    repo: string,
    sha: string,
    status: { context: string; state: CommitState; description: string },
  ): Promise<void>;
  /** Squash-merges; fails if the head is no longer `sha`. */
  mergePullRequest(
    repo: string,
    number: number,
    input: { sha: string; title: string },
  ): Promise<{ sha: string }>;
}

/** owner/name from an HTTPS git URL (or the last two path parts of a file:// URL). */
export function repoSlug(gitUrl: string): string {
  const path = gitUrl.replace(/^[a-z]+:\/\/[^/]*\//, '').replace(/\.git$/, '');
  const parts = path.split('/').filter(Boolean);
  return parts.slice(-2).join('/');
}
