/** The ad platform port. One campaign is one ad variant. Money is micro-dollars. */
export interface CreateCampaignInput {
  name: string;
  dailyBudgetMusd: number;
  /** YYYY-MM-DD */
  startDate: string;
  /** YYYY-MM-DD, inclusive */
  endDate: string;
  headline: string;
  body: string;
  imagePath: string;
  landingUrl: string;
  targeting: { subreddits: string[]; countries: string[] };
}

export interface DailyStat {
  day: string;
  spendMusd: number;
  impressions: number;
  clicks: number;
}

export interface AdPlatform {
  createCampaign(input: CreateCampaignInput): Promise<{ externalId: string }>;
  pauseCampaign(externalId: string): Promise<void>;
  getDailyStats(externalId: string, fromDate: string, toDate: string): Promise<DailyStat[]>;
}
