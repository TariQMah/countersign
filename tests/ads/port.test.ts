import { describe, expect, it } from 'vitest';
import { checkConfig } from '../../src/config/check.js';
import { Config, ConfigError } from '../../src/config/loader.js';
import { RedditAdsAdapter } from '../../src/publisher/ads/reddit.js';
import { FakeAdPlatform } from '../../src/testing/fake-ads.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';

describe('ad platform port', () => {
  it('ads.yaml is loaded and checked', () => {
    expect(new Config().ads('demo')).toMatchObject({
      platform: 'reddit_ads',
      max_campaign_days: 14,
    });
    const dir = tempConfigDir();
    editYaml(dir, 'businesses/demo/ads.yaml', (v) => ({ ...v, pause_at_budget_share: 1.5 }));
    expect(() => checkConfig(new Config(dir))).toThrow(ConfigError);
  });

  it('FakeAdPlatform creates, pauses and reports', async () => {
    const f = new FakeAdPlatform();
    const { externalId } = await f.createCampaign({
      name: 'c-v1',
      dailyBudgetMusd: 5_000_000,
      startDate: '2026-12-02',
      endDate: '2026-12-03',
      headline: 'h',
      body: 'b',
      imagePath: 'x.png',
      landingUrl: 'https://example.com',
      targeting: { subreddits: ['SaaS'], countries: ['US'] },
    });
    f.setStats(externalId, '2026-12-02', { spendMusd: 4_000_000, impressions: 900, clicks: 9 });
    expect(await f.getDailyStats(externalId, '2026-12-01', '2026-12-31')).toEqual([
      { day: '2026-12-02', spendMusd: 4_000_000, impressions: 900, clicks: 9 },
    ]);
    await f.pauseCampaign(externalId);
    expect(f.campaigns.get(externalId)!.status).toBe('paused');
  });

  it('RedditAdsAdapter refuses with not_configured until the API reference is read', async () => {
    const a = new RedditAdsAdapter({
      clientId: 'x',
      clientSecret: 'y',
      refreshToken: 'z',
      accountId: 'a',
    });
    await expect(a.pauseCampaign()).rejects.toMatchObject({ code: 'not_configured' });
  });
});
