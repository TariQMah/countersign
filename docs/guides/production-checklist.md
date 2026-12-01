---
title: 'Production checklist'
description: 'Hand-run checks that verify each Countersign capability against the real services you configured, from Paperclip and the Engineer to backups, Reddit, ads, email and audits.'
---

# Production checklist

The automated test suite runs against fakes. These checks run by hand against
the real services you configured, once after deploying and again after changing
a provider. Rows marked **owner** need you to act or judge. Live test files are
`*.live.test.ts` and skip themselves unless `LIVE=1`.

Set up the server first: [Deploying to a server](deploy.md).

## Control plane and the Engineer

| Kind | How to run | Passes when |
| --- | --- | --- |
| live | On a machine that reaches Paperclip: `LIVE=1 CONTROL_PLANE_URL=<url> CONTROL_PLANE_API_KEY=<key> pnpm vitest run tests/controlplane/paperclip.live.test.ts` | 7 passed. (Passes against Paperclip 2026.1117.0.) |
| live | In Paperclip, create an issue assigned to `engineer` in `demo`, titled `Add HELLO.md`, whose description is the block below. Wait. | Within 15 minutes, with no other action, a pull request adding `HELLO.md` exists in `product`, and `runs` (succeeded), `seat_usage` (one row), the `PR:` comment and ticket status `in_review` exist. |

The ticket description for the Engineer check above:

```
---
type: pull_request
repo: product
goal: business
dod: HELLO.md exists and contains the word hello
---
```

Check the records:

```bash
docker compose exec postgres psql -U platform -d platform -c "select status, step_count, checkpoint->>'pr_url' from platform.runs order by created_at desc limit 1"
```

```bash
docker compose exec postgres psql -U platform -d platform -c "select seat, effort, tokens_in, tokens_out, exit_code from platform.seat_usage order by created_at desc limit 1"
```

## Models and Telegram

| Kind | How to run | Passes when |
| --- | --- | --- |
| live | On the server, with `OPENROUTER_API_KEY` set on `llm-proxy` and a business ceiling above 0 (`countersign ceiling set --business demo --usd 5`): `docker compose run --rm -e LIVE=1 -e LLM_PROXY_URL=http://llm-proxy:8080 worker pnpm vitest run tests/llmproxy/ping.live.test.ts`, or run `countersign llm ping --business demo --model <m>` for `gpt-6-luna`, `haiku-5.5` and `deepseek-v4.1-flash` | Each returns text and writes an `llm_calls` row with the right vendor and a cost above 0 |
| live | From the owner Telegram account send `/ceiling demo 50`; then send the same from another account | The first sets the ceiling and replies; the second gets no reply and changes nothing (`countersign ceiling show --business demo`) |

## Waitlist, analytics and backups

| Kind | How to run | Passes when |
| --- | --- | --- |
| live | Deploy the page for `demo` ([waitlist guide](waitlist.md)). Print a tagged link with `countersign link --business demo --source reddit --campaign test --content t1`, open it, sign up, answer the pricing question, then `docker compose run --rm scheduler countersign job run ingest:d1` (or wait for :05) | One `signup` and one `pricing_answer` in `platform.demand_events` with the link's `utm_*` values |
| live | `docker compose run --rm scheduler countersign job run backup:nightly`, then `docker compose run --rm scheduler countersign restore-test` | Three objects under `backups/<today>/` in R2, and the output is `restore ok <today>` |

## Reddit desk

Before going live, put your real subreddits and their rules in `reddit.yaml`. You post every reply by hand.

| Kind | How to run | Passes when |
| --- | --- | --- |
| owner | Put the real subreddits and their rules in `config/businesses/<b>/reddit.yaml`. Paste 5 real threads in Telegram with `/thread <b> <url>` and the thread text on the lines after it. Wait for `reddit:scan` (every 30 minutes) and the drafts, then read the next digest after `digest_time`. Answer each draft with `/posted <id> [edited]` or `/skip <id>` | You judge at least 3 of the drafts postable after light editing. If fewer, apply rule 3 with the drafts attached (`countersign reddit stats --business <b> --days 7 --format text` shows the counts). |

## Chief of Staff

First: set the business stop rule (`docker compose run --rm worker countersign business stop-rule --business demo --date <YYYY-MM-DD> --budget-usd <n>`).

| Kind | How to run | Passes when |
| --- | --- | --- |
| owner | Read `config/agents/chief/evals/pushback.jsonl`. Each line is `{id, instruction, kind, seed}`. A `bad` item's id names its kind: contradicts a measured assumption, repeats a stopped experiment, over budget, irreversible with no undo, or spends on an owner belief. The `seed` is the evidence Chief sees | You confirm the 20 `bad` items are bad and the 20 `sound` items are sound. Edit the file yourself (it is a locked path) or tell me which items to change |
| live | `docker compose run --rm worker countersign chief test --file config/agents/chief/evals/pushback.jsonl` (about 120 model calls with purpose `planted`) | The output has `"passed": true`: at least 18 bad items objected to with valid evidence, and at most 3 sound items objected to |

## Ads

The Reddit Ads adapter is not implemented yet ([ADR 0007](../adr/0007-reddit-ads-adapter.md)), so this check cannot pass until it is. It will need: a Reddit Ads account with API access, prepaid or on a virtual card whose limit equals the monthly ad budget; `REDDIT_ADS_CLIENT_ID`, `REDDIT_ADS_CLIENT_SECRET` and `REDDIT_ADS_REFRESH_TOKEN` in `.env` (publisher only); `account_id` and targeting in `config/businesses/demo/ads.yaml`; at least one image in `config/businesses/demo/ad_images/`.

| Kind | How to run | Passes when |
| --- | --- | --- |
| owner | `/adbudget demo 20`. `docker compose run --rm worker countersign ads propose --business demo --campaign live-test --daily-usd 5 --days 2 --image <file>`. When the variants arrive for approval, `/approve` one and `/deny` the others. The next day: `docker compose run --rm scheduler countersign job run ads:hourly`. Then `docker compose run --rm worker countersign ads pause --business demo --campaign live-test-v<k>` | The campaign exists in Reddit Ads with a 5 dollar daily budget and the right dates; `platform.ad_spend_daily` matches the Reddit Ads dashboard; and an `ad_campaign_pause` request pauses it there |

## Warehouse and email

First: a Resend account with a verified sending domain, `EMAIL_API_KEY` and `UNSUBSCRIBE_HMAC_KEY` in `.env`, and `config/businesses/demo/segments.yaml` with your verified `email_from`. Without the key, `email_send` is refused with `not_configured`.

| Kind | How to run | Passes when |
| --- | --- | --- |
| live | With `csv_dedupe` in the warehouse (`docker compose run --rm worker countersign warehouse index` once after deploying), create a ticket for the Engineer: `countersign ticket create --business demo --agent engineer --type pull_request --repo product --title "Deduplicate customers.csv" --dod "customers.csv has no duplicate rows"` and let the worker run it | `select * from platform.utility_calls` shows a `csv_dedupe` call for that ticket, and the pull request's diff adds no new deduplication code |
| owner | Sign up on the waitlist page with your own address (opt in). Add a segment to `segments.yaml` that only you match (for example `recent_1d: {signed_up_within_days: 1}` on a fresh database). Write a brief file (task, 3 good and 2 bad examples, rubric) and run `docker compose run --rm worker countersign email propose --business demo --segments recent_1d --brief-file <path>`. Approve the send with `/approve <id>` | The email arrives, and its unsubscribe link sets `unsubscribed_at` on your waitlist row |

## Audit and tuning

First: `audit_tuning_monthly_cap_musd` in `config/businesses/demo/business.yaml`
(the placeholder is 25 dollars), and the `safety` tag on the eval tasks that must never regress
(`countersign evals tag <id> safety`).

| Kind | How to run | Passes when |
| --- | --- | --- |
| live | Import at least 30 `reddit_draft` eval tasks (`countersign evals import --business demo --file <path>`), then `docker compose run --rm worker countersign replay --business demo --ticket-type reddit_draft --call draft --models gpt-6-luna --efforts low --n 30` | The output is a table of pass rate and mean cost per model and effort, and `platform.replay_results` has matching rows (30 per model and effort) |
