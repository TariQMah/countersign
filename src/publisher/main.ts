import { checkConfigOrExit } from '../config/check.js';
import { Config } from '../config/loader.js';
import { controlPlaneFromEnv } from '../controlplane/builtin.js';
import { systemClock } from '../db/clock.js';
import { createPool } from '../db/pool.js';
import { GitHubHost } from '../githost/github.js';
import { DEFAULT_DATA_DIR } from '../harness/run.js';
import { log } from '../log.js';
import { RedditAdsAdapter } from './ads/reddit.js';
import { HttpEmailSender } from './email/http.js';
import { buildPublisher } from './service.js';
import type { PublisherDeps } from './types.js';

const config = new Config();
checkConfigOrExit(config);
const db = createPool();
const deps: PublisherDeps = {
  db,
  config,
  clock: systemClock,
  cp: controlPlaneFromEnv(() => db),
  githost: new GitHubHost(process.env.GITHUB_TOKEN_PUBLISHER ?? ''),
  gitToken: process.env.GITHUB_TOKEN_PUBLISHER || undefined,
  dataDir: DEFAULT_DATA_DIR,
  extras: {
    // Email through Resend's HTTP API, and the D1 reads for recipients.
    email: new HttpEmailSender({ apiKey: process.env.EMAIL_API_KEY ?? '' }),
    emailConfigured: Boolean(process.env.EMAIL_API_KEY),
    unsubscribeKey: process.env.UNSUBSCRIBE_HMAC_KEY || undefined,
    cloudflare: {
      token: process.env.CLOUDFLARE_API_TOKEN ?? '',
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    },
    // the three REDDIT_ADS_* values live only in the publisher's environment.
    adsConfigured: Boolean(
      process.env.REDDIT_ADS_CLIENT_ID &&
      process.env.REDDIT_ADS_CLIENT_SECRET &&
      process.env.REDDIT_ADS_REFRESH_TOKEN,
    ),
    adsFor: (business: string) =>
      new RedditAdsAdapter({
        clientId: process.env.REDDIT_ADS_CLIENT_ID ?? '',
        clientSecret: process.env.REDDIT_ADS_CLIENT_SECRET ?? '',
        refreshToken: process.env.REDDIT_ADS_REFRESH_TOKEN ?? '',
        accountId: config.ads(business)?.account_id ?? '',
      }),
  },
};
const app = buildPublisher(deps);
await app.listen({ host: '0.0.0.0', port: 8081 });
log.info({ port: 8081 }, 'publisher listening');
