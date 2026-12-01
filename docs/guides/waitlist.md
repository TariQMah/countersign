---
title: 'Waitlist site'
description: 'Deploy a per-business waitlist and pricing-question page on Cloudflare Workers and D1, with UTM attribution and signed unsubscribe links.'
---

# Waitlist site

The waitlist page is how Countersign measures demand: signups, answers to the
pricing question and deposits are ingested hourly and attributed by UTM tag.

One Cloudflare Worker with static assets serves every business, deployed once per
business with `--env <business>`. Run these from the repository root with
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set (the token can edit Workers,
D1 and R2).

1. Create the D1 database and note its ID:

```bash
pnpm wrangler d1 create waitlist-demo
```

2. Put the ID into `config/businesses/demo/business.yaml` as `d1_database_id`, and
   into `sites/waitlist/wrangler.toml` under `[[env.demo.d1_databases]]`.
   `PRICING_OPTIONS` in `[env.demo.vars]` must equal `pricing_question.options`.

3. Create the tables:

```bash
pnpm wrangler d1 execute waitlist-demo --env demo --remote --file sites/waitlist/schema.sql --config sites/waitlist/wrangler.toml
```

4. Set the unsubscribe key (the same `UNSUBSCRIBE_HMAC_KEY` the publisher uses):

```bash
pnpm wrangler secret put UNSUBSCRIBE_HMAC_KEY --env demo --config sites/waitlist/wrangler.toml
```

5. Render the page from `config/businesses/demo/waitlist.md` and deploy:

```bash
pnpm tsx scripts/build-waitlist.ts --business demo
```

```bash
pnpm wrangler deploy --env demo --config sites/waitlist/wrangler.toml
```

6. Route the business's `landing_url` domain to the `waitlist-demo` Worker in the
   Cloudflare dashboard (Workers → waitlist-demo → Domains & Routes).

Endpoints: `POST /api/event`, `POST /api/waitlist`, `POST /api/pricing`, and
`GET /u?e=<email_hash>&s=<signature>` for unsubscribing.
