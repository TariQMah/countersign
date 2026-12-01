import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { runDemo } from '../../src/demo/index.js';
import { BASE_URL } from '../helpers/db.js';

describe('countersign demo', () => {
  it('runs the whole loop on a throwaway database and drops it afterwards', async () => {
    let out = '';
    const r = await runDemo({ databaseUrl: BASE_URL, write: (s) => (out += s) });

    // Escalation: the first scan answer is rejected, the next step accepts.
    expect(out).toMatch(/gpt-6-luna@none\s+\S+\s+rejected: not valid JSON/);
    // The review ladder: an L0 check, then a cross-vendor L1 failure, then a pass.
    expect(out).toContain('L0 sub_rules: the subreddit does not allow links');
    expect(out).toMatch(/L0 pass, L1 fail \(gpt-6-luna\)/);
    expect(out).toMatch(/L0 pass, L1 pass \(haiku-5\.5\)/);
    expect(out).toContain('publish_actions rows: 0');
    // The publish gate refuses without reviews, merges with them, and holds a migration for the owner.
    expect(out).toContain('refused: missing_reviews:L0,L1,L3');
    expect(out).toContain('executed: PR #1 merged');
    expect(out).toContain('awaiting_owner: a migration is tier 2');
    expect(out).toContain('approved: PR #2 merged');
    // Ceilings refuse before the provider is called.
    expect(out).toContain('refused before it reaches a provider: ceiling_reached');

    const admin = new pg.Client({ connectionString: BASE_URL });
    await admin.connect();
    const left = await admin.query('select 1 from pg_database where datname = $1', [r.database]);
    await admin.end();
    expect(left.rows).toHaveLength(0);
  }, 60_000);
});
