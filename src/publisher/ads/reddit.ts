import { PlatformError } from '../../errors.js';
import type { AdPlatform } from './port.js';

/**
 * The Reddit Ads adapter. Not implemented yet: every call is refused with not_configured, so no
 * campaign can be created or spend money by accident. The budget rules, variant pausing and
 * ledger around it are complete and tested against FakeAdPlatform. What the adapter needs from
 * the API is listed in docs/adr/0007-reddit-ads-adapter.md; contributions are welcome.
 */
export class RedditAdsAdapter implements AdPlatform {
  constructor(
    private readonly creds: {
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      accountId: string;
    },
  ) {}

  private refuse(): never {
    throw new PlatformError(
      'not_configured',
      'the Reddit Ads adapter is not implemented yet (see docs/adr/0007-reddit-ads-adapter.md)',
    );
  }

  async createCampaign(): Promise<{ externalId: string }> {
    return this.refuse();
  }

  async pauseCampaign(): Promise<void> {
    return this.refuse();
  }

  async getDailyStats(): Promise<never> {
    return this.refuse();
  }
}
