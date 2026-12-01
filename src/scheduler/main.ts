import { lazyDeps } from '../cli/deps.js';
import { checkConfigOrExit } from '../config/check.js';
import { log } from '../log.js';
import type { SchedulerDeps } from './jobs.js';
import { R2Store } from './objects.js';
import { startScheduler } from './runner.js';

const base = lazyDeps();
checkConfigOrExit(base.config);
const env = process.env;
const deps: SchedulerDeps = Object.assign(base, {
  cloudflare: { token: env.CLOUDFLARE_API_TOKEN ?? '', accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '' },
  objects: env.R2_ENDPOINT
    ? new R2Store(
        env.R2_ENDPOINT,
        env.R2_BUCKET ?? '',
        env.R2_ACCESS_KEY_ID ?? '',
        env.R2_SECRET_ACCESS_KEY ?? '',
      )
    : undefined,
});
const crons = startScheduler(deps);
log.info({ jobs: crons.map((c) => c.name) }, 'scheduler started');
process.on('SIGTERM', () => {
  for (const c of crons) c.stop();
  process.exit(0);
});
