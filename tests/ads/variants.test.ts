import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runOnce } from '../../src/harness/run.js';
import { FakeAdPlatform } from '../../src/testing/fake-ads.js';
import { adsPause, adsPropose } from '../../src/workflows/ads/variants.js';
import { M, setBudget } from '../helpers/ads.js';
import { tempConfigDir } from '../helpers/deps.js';
import { l3pass, pass } from '../helpers/review.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

const variants = {
  variants: [
    {
      headline: 'Stop chasing late invoices',
      body: 'Reminders go out when an invoice is overdue.',
    },
    { headline: 'Invoices that match your studio', body: 'Set your logo and colors once.' },
    {
      headline: 'Send an invoice from your phone',
      body: 'Two minutes from job done to invoice sent.',
    },
  ],
};

describe('ad_variants', () => {
  let w: WorkflowSetup;
  let ads: FakeAdPlatform;
  beforeEach(async () => {
    const dir = tempConfigDir();
    writeFileSync(join(dir, 'businesses/demo/ad_images/hero.png'), 'png');
    w = await workflowSetup({ configDir: dir, now: '2026-12-01T12:00:00Z' });
    ads = new FakeAdPlatform();
    (w.deps as { publisherExtras?: Record<string, unknown> }).publisherExtras = {
      ads,
      adsConfigured: true,
    };
    await setBudget(w.deps, 300);
  });
  afterEach(async () => w.drop());

  it('L3 fails one variant: two artifacts published, one experiment with a budget for two', async () => {
    await adsPropose(w.deps, {
      business: 'demo',
      campaign: 'dec-test',
      dailyUsd: '5',
      days: '7',
      image: 'hero.png',
      angle: 'late payments',
    });
    w.proxy.fake.enqueue(
      { purpose: 'work', ticket_type: 'ad_variants', content: variants },
      { purpose: 'l1', content: pass() },
      { purpose: 'l3', content: l3pass() },
      { purpose: 'l1', content: pass() },
      { purpose: 'l3', content: l3pass({ verdict: 'fail', reasons: ['unsupported claim'] }) },
      { purpose: 'l1', content: pass() },
      { purpose: 'l3', content: l3pass() },
    );
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'succeeded',
    });
    const prompt = JSON.stringify(w.proxy.fake.requests[0].body.messages);
    expect(prompt).toContain('late payments');
    const acts = (
      await w.deps.db.query(
        `select a.idempotency_key, a.status, a.payload, r.content_summary from publish_actions a
           cross join lateral (select summary as content_summary from artifacts where id = a.artifact_id) r
          order by r.content_summary`,
      )
    ).rows;
    expect(acts).toHaveLength(2);
    expect(acts.map((a) => a.content_summary)).toEqual([
      'Send an invoice from your phone',
      'Stop chasing late invoices',
    ]);
    expect(
      acts.every((a) => a.status === 'awaiting_owner' && a.idempotency_key.startsWith('adcreate:')),
    ).toBe(true);
    const e = (await w.deps.db.query('select * from experiments')).rows;
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({
      hypothesis: 'Ad test dec-test',
      metric: 'cost_per_signup_musd',
      budget_musd: 5 * 7 * 2 * M,
      stop_rule: {
        metric: 'spend_musd',
        op: '>=',
        value: 70 * M,
        min_sample: 0,
        sample: 'days',
        utm_campaign: 'dec-test',
      },
    });
    expect(acts[0].payload).toEqual({ experiment_id: e[0].id });
    const t = [...w.deps.cp.tickets.values()].find((x) => x.title === 'Ad variants dec-test')!;
    expect(w.deps.cp.statusOf(t.id)).toBe('awaiting_owner');
  });

  it('builds slugs, tagged links and dates per variant; all three dropped escalates', async () => {
    await adsPropose(w.deps, {
      business: 'demo',
      campaign: 'esc',
      dailyUsd: '5',
      days: '2',
      image: 'hero.png',
    });
    const no = {
      purpose: 'l1',
      content: { verdict: 'fail', reasons: ['advert'], confidence: 'high' },
    };
    w.proxy.fake.enqueue(
      { purpose: 'work', ticket_type: 'ad_variants', content: variants },
      no,
      no,
      no,
    );
    expect(await runOnce(w.deps, { business: 'demo', agent: 'growth' })).toMatchObject({
      status: 'failed',
    });
    expect((await w.deps.db.query('select * from experiments')).rows).toHaveLength(0);
    expect(
      (await w.deps.db.query("select body from notifications where kind = 'escalation'")).rows,
    ).toHaveLength(1);
    const { readArtifact } = await import('../../src/review/artifacts.js');
    const rows = (await w.deps.db.query(`select * from artifacts where kind = 'ad_variant'`)).rows;
    const v = rows
      .map((a) => JSON.parse(readArtifact(w.deps.dataDir, a).content))
      .sort((a, b) => a.campaign_slug.localeCompare(b.campaign_slug));
    expect(v.map((x) => x.campaign_slug)).toEqual(['esc-v1', 'esc-v2', 'esc-v3']);
    expect(v[1]).toMatchObject({
      start_date: '2026-12-02',
      end_date: '2026-12-03',
      daily_budget_musd: 5 * M,
      image: 'hero.png',
      landing_url:
        'https://example.com?utm_source=reddit_ads&utm_medium=paid&utm_campaign=esc-v2&utm_content=v2',
    });
  });

  it('ads propose refuses a missing image or a bad slug', async () => {
    const o = { business: 'demo', campaign: 'x', dailyUsd: '5', days: '2', image: 'hero.png' };
    await expect(adsPropose(w.deps, { ...o, image: 'nope.png' })).rejects.toMatchObject({
      code: 'missing_image',
    });
    await expect(adsPropose(w.deps, { ...o, campaign: 'Bad Slug' })).rejects.toMatchObject({
      code: 'bad_args',
    });
    await expect(adsPause(w.deps, { business: 'demo', campaign: 'nope-v1' })).rejects.toMatchObject(
      { code: 'unknown_campaign' },
    );
  });
});
