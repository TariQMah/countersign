---
title: 'Adding a business'
description: 'Run another business on the same Countersign instance with its own config, ceilings, tickets and ledger. No code changes.'
---

# Adding a business

One Countersign instance runs any number of businesses. No code changes are needed. Replace `<slug>` with the new business slug.

1. Copy `config/businesses/demo/` to `config/businesses/<slug>/` and edit every
   value: `business.yaml`, `repos.yaml`, `reddit.yaml`, `ads.yaml`,
   `segments.yaml`, `handbook.md`, `facts.md`, `banned_claims.txt`, `waitlist.md`,
   `ad_images/`, and `agents/<agent>/notes.md` for `engineer`, `growth` and
   `chief`. Files you leave out turn the matching desk off. Then check:

```bash
docker compose run --rm worker countersign config check
```

2. Only if you use Paperclip: create a company named `<slug>` and the agents
   `engineer`, `growth` and `chief` with heartbeats and wakes disabled
   ([Paperclip guide](paperclip.md)). The built-in control plane needs nothing.

3. Create the business rows:

```bash
docker compose run --rm worker countersign business create --slug <slug>
```

4. Set ceilings for the business, each team and each agent (a ceiling of 0 refuses every call):

```bash
docker compose run --rm worker countersign ceiling set --business <slug> --all-levels --usd <n>
```

Then tune single levels, for example the marketing team:

```bash
docker compose run --rm worker countersign ceiling set --business <slug> --team market --usd <n>
```

5. Optional: create the D1 database and deploy the waitlist page with `--env <slug>`
   ([waitlist guide](waitlist.md)): add an `[env.<slug>]` block to `sites/waitlist/wrangler.toml`,
   put the D1 ID into `business.yaml` as `d1_database_id`, then deploy.

6. Set the business stop rule: the date and total budget at which the Chief of Staff opens a stop review.

```bash
docker compose run --rm worker countersign business stop-rule --business <slug> --date <YYYY-MM-DD> --budget-usd <n>
```

7. If you run ads, set the monthly ad budget:

```bash
docker compose run --rm worker countersign adbudget set --business <slug> --usd <n>
```
