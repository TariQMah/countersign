// Renders config/businesses/<b>/waitlist.md into sites/waitlist/public/index.html.
// Usage: pnpm tsx scripts/build-waitlist.ts --business <b>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../src/config/loader.js';
import { parseWaitlistMd, renderWaitlistPage } from '../src/sites/waitlist-page.js';

const i = process.argv.indexOf('--business');
const business = i >= 0 ? process.argv[i + 1] : undefined;
if (!business) {
  process.stderr.write(
    JSON.stringify({ error: 'bad_args', detail: '--business <b> is required' }) + '\n',
  );
  process.exit(1);
}
const config = new Config();
const copy = parseWaitlistMd(
  readFileSync(config.path('businesses', business, 'waitlist.md'), 'utf8'),
);
const out = join(import.meta.dirname, '..', 'sites', 'waitlist', 'public', 'index.html');
mkdirSync(join(out, '..'), { recursive: true });
writeFileSync(out, renderWaitlistPage(copy, config.business(business)));
process.stdout.write(JSON.stringify({ business, written: out }) + '\n');
