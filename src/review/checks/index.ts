/** An L0 check: a function that returns pass or fail with reasons. */
export interface CheckInput {
  /** The text the check reads (a diff, a draft, an email body…). */
  text: string;
  /** Further values a check needs (a subreddit entry, mentions_product…). */
  extra: Record<string, unknown>;
  /** The worktree, for checks that run repository commands. */
  worktree?: string;
  /** The ticket type's check_params. */
  params: Record<string, unknown>;
  /** Business-level context: slug, name, allowed_domains, banned claims, repo config. */
  business?: { slug: string; name: string; allowedDomains: string[]; bannedClaims: string[] };
  repo?: {
    test_command: string;
    lint_command: string;
    allowed_paths: string[] | null;
    pii_allow_globs: string[];
  };
  timeoutSeconds?: number;
}
export interface CheckResult {
  pass: boolean;
  reasons: string[];
}
export type CheckFn = (input: CheckInput) => CheckResult | Promise<CheckResult>;

/** Check name → implementation. Each check file registers itself; tests may register their own. */
export const CHECKS: Record<string, CheckFn> = {};

export function registerCheck(name: string, fn: CheckFn): void {
  CHECKS[name] = fn;
}

/** Runs each named check in order. Unknown names fail with a reason. */
export async function runChecks(
  names: readonly string[],
  input: CheckInput,
): Promise<{ name: string; result: CheckResult }[]> {
  const out: { name: string; result: CheckResult }[] = [];
  for (const name of names) {
    const fn = CHECKS[name];
    out.push({
      name,
      result: fn ? await fn(input) : { pass: false, reasons: [`unknown check ${name}`] },
    });
  }
  return out;
}
