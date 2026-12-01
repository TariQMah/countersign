import type { AdPlatform, CreateCampaignInput, DailyStat } from '../publisher/ads/port.js';

interface FakeCampaign extends CreateCampaignInput {
  externalId: string;
  status: 'active' | 'paused';
  /** day → stats; set by tests with setStats. */
  stats: Map<string, Omit<DailyStat, 'day'>>;
}

/** An in-memory AdPlatform for tests. */
export class FakeAdPlatform implements AdPlatform {
  readonly campaigns = new Map<string, FakeCampaign>();
  /** Calls to getDailyStats fail while this is above 0 (it counts down). */
  failNext = 0;
  private seq = 0;

  async createCampaign(input: CreateCampaignInput) {
    const externalId = `fake-${++this.seq}`;
    this.campaigns.set(externalId, { ...input, externalId, status: 'active', stats: new Map() });
    return { externalId };
  }

  async pauseCampaign(externalId: string) {
    const c = this.campaigns.get(externalId);
    if (!c) throw new Error(`no campaign ${externalId}`);
    c.status = 'paused';
  }

  async getDailyStats(externalId: string, fromDate: string, toDate: string) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('fake ad platform failure');
    }
    const c = this.campaigns.get(externalId);
    if (!c) throw new Error(`no campaign ${externalId}`);
    return [...c.stats.entries()]
      .filter(([day]) => day >= fromDate && day <= toDate)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, s]) => ({ day, ...s }));
  }

  setStats(externalId: string, day: string, s: Omit<DailyStat, 'day'>) {
    this.campaigns.get(externalId)!.stats.set(day, s);
  }
}
