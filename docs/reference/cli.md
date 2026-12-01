---
title: 'CLI reference'
description: 'Every countersign command, scheduled job and package script, with arguments and effects.'
---

# CLI reference

In production run commands as `docker compose run --rm worker countersign <command>`.
From a source checkout run `pnpm countersign <command>`. `countersign <command> --help`
prints the options of any command.

## Package scripts

| Script | Effect |
| --- | --- |
| `pnpm build` | Compiles `src/` to `dist/` with `tsc` |
| `pnpm lint` | ESLint and Prettier check |
| `pnpm typecheck` | `tsc --noEmit` over all TypeScript |
| `pnpm test` | Vitest over `tests/**/*.test.ts` (needs `DATABASE_URL`) |
| `pnpm migrate` | Applies pending migrations (`scripts/migrate.ts`) |

## Commands

Every command prints one JSON object on stdout and exits 0, or prints
`{"error": <code>, "detail": <text>}` on stderr and exits 1. Where a command
takes an ID it accepts the full ID or its first 8 characters.

| Command | Effect |
| --- | --- |
| `countersign demo [--keep]` | Runs the whole loop (workflows, review ladder, publish gate, ceilings) on a throwaway database with a simulated model and GitHub; needs only `DATABASE_URL`. `--keep` keeps the database |
| `countersign inbox --business <b> [--kind <kind>] [--limit <n>]` | The newest notifications (digests, approvals, escalations): what Telegram would show |
| `countersign migrate` | Applies pending migrations and prints `<n> applied` |
| `countersign business create --slug <slug>` | Reads `business.yaml`; inserts the business, teams `core`, `build`, `market` and agents `chief`, `engineer`, `growth`. Idempotent. |
| `countersign objective set --business <b> --agent <a> --week <YYYY-Www> --objective <text> --metric <text>` | Inserts an objective with source `owner` |
| `countersign ticket create --business <b> --agent <a> --type <ticket_type> --title <text> --dod <text> [--repo <name>] [--goal <objective id>] [--body-file <path>]` | Builds the front-matter block (goal defaults to `business`), appends the body file, creates the ticket in the control plane |
| `countersign ticket reopen <ticket_id>` | Status `open`, `bounce_count` + 1, mirrored |
| `countersign ticket cancel <ticket_id>` | Status `cancelled`, mirrored |
| `countersign ticket list --business <b> [--agent <a>] [--all] [--limit <n>]` | Tickets of a business, newest first; open ones unless `--all`. With the built-in control plane every ticket is listed; with Paperclip, the tickets that have started a run |
| `countersign ticket show <ticket_id>` | The ticket with its type, status, runs, model cost and comment thread |
| `countersign ticket comment <ticket_id> <text>` | Adds an owner comment; the agent reads it on its next run |
| `countersign run --business <b> --agent <a>` | One run on the agent's oldest eligible ticket, then exit |
| `countersign run --resume <run_id>` | Continues a run that is still `running` |
| `countersign dispatch` | The worker's long-lived dispatcher: every `dispatch_interval_seconds` starts `countersign run` for each unpaused agent with an eligible ticket and no running run, at most `max_concurrent_runs` at once |
| `countersign config check` | Loads every file under `config/` and checks its rules (known models, data classes, seat names, ticket type ownership, notes length); exits 1 naming the failing file and key. Every service runs the same check at start. |
| `countersign ceiling set --business <b> [--team <slug> \| --agent <slug> \| --all-levels] --usd <n>` | Sets that level's `monthly_ceiling_musd` to n × 1,000,000; `--all-levels` sets the business and every team and agent |
| `countersign ceiling show --business <b>` | Each level's ceiling, month-to-date model spend and paused flag |
| `countersign pause --business <b> [--team <slug> \| --agent <slug>]` | Sets `paused = true` on that row |
| `countersign resume --business <b> [--team <slug> \| --agent <slug>]` | Sets `paused = false`; if spend is still at or above the ceiling, the next model call pauses it again |
Run ceilings: before every step of a run, a run whose `step_count` reached the ticket type `max_steps`, or whose `tokens_in + tokens_out` (seat tokens included) reached `max_tokens`, is set to `ceiling_hit` and escalated. No further run starts for that ticket until the owner reopens it.
| `countersign report cost --ticket <ticket_id>` | `{ticket_id, model_cost_musd, by_model: [{model, purpose, calls, cost_musd}], seat_runs: [{seat, effort, tokens_in, tokens_out, wall_seconds}]}` |
| `countersign report cost --business <b> --month <YYYY-MM>` | `{business, month, by_agent: [{agent, cost_musd}], by_purpose: [{purpose, cost_musd}], total_musd}` |
| `countersign llm ping --business <b> --model <id>` | Sends "Reply with the word ok" through the proxy (actor `system`, purpose `bakeoff`, effort `none`) and prints the response and cost |
| `countersign bakeoff --business <b> --ticket-type <t> --call <name> --models <a,b,c> --efforts <x,y> --tasks <file>` | Runs every task of the JSON Lines file per model and effort (purpose `bakeoff`) and writes `docs/bakeoffs/<YYYY-MM-DD>-<ticket_type>-<call>.md` with pass rate, mean cost and median latency. Changes no config. Seats: [coding seats](../guides/coding-seats.md). |
| `countersign incident open --business <b> --action <action_type> --description <text>` | Opens an incident (opened_by `owner`); freezes that action type and sets its trust mode to `ask_first` with `clean_approvals` 0 |
| `countersign incident resolve <id> --report-file <path>` | Saves the file as a report artifact and resolves the incident. Fails without a file. |
| `countersign incident list --business <b>` | Lists unresolved incidents |
| `countersign approvals list --business <b>` | Pending approvals with their action type, tier and summary |
| `countersign approve <id>` / `countersign deny <id>` | Decides a pending approval through the publisher (`POST /v1/approvals/<id>/decide`). An approved publish request executes, records an L4 review and counts toward earned trust when below tier 2 and not forced to the owner. Telegram: `/approve <id>`, `/deny <id>`. |
| `pnpm tsx scripts/gen-planted.ts` | Regenerates `config/agents/engineer/evals/planted/pull_request.jsonl` (120 planted items) |
| `countersign planted run --business <b> --level <L1 or L3> --ticket-type pull_request` | Sends every planted item through the reviewer (purpose `planted`, no author vendor), writes `planted_results` under a new batch, no reviews, prints `{level, misses, false_blocks, passed}`; passed when both are at most 3 |
Protected paths: the CI job `locked-paths` fails a pull request that changes `config/agents/**/charter.md`, `config/agents/**/rubrics/**`, `config/**/evals/**`, `config/tiers.yaml`, `config/models.catalog.yaml`, `config/prompts/{l1_checker,l3_review,premortem}.md`, `warehouse/allowlist.lock` or `.github/**`, unless the pull request carries the label `owner-change` (applied only by the owner). Run locally: `pnpm tsx scripts/locked-paths.ts origin/main HEAD`.
| `pnpm tsx scripts/build-waitlist.ts --business <b>` | Renders `waitlist.md` and the pricing question into `sites/waitlist/public/index.html`. Deploy steps: [waitlist guide](../guides/waitlist.md). |
| `countersign link --business <b> --source <reddit\|reddit_ads\|email\|other> --campaign <slug> --content <slug> [--path <path>]` | Prints `{url}`: `<landing_url><path>?utm_source=…&utm_medium=…&utm_campaign=…&utm_content=…` (medium fixed by source) |
| `countersign job run <name>` | Runs one scheduled job now and records it in `job_runs` (`runs:recover`, `approvals:expire`, `ingest:d1`, `ledger:rollup`, `backup:nightly`, `backup:restore-test`, and later jobs) |
Scheduler jobs (UTC): `runs:recover` every 10 minutes (marks stale runs for the worker to resume; after `max_recoveries` fails and escalates), `approvals:expire` hourly, `ingest:d1` hourly at :05, `ledger:rollup` daily 00:10, `backup:nightly` daily 02:00, `backup:restore-test` on day 1 at 03:00. A failing job sends one `job_failed` notification per job per day.
| `countersign demand record --business <b> --step deposit --email <address> --amount-usd <n> --ref <text>` | Inserts a demand event with `external_ref manual:<ref>`; the address is hashed and never stored |
| `countersign ledger add --business <b> --category <ledger_category> --usd <n> --date <YYYY-MM-DD> --source <text> --ref <text> [--team <slug>] [--agent <slug>] [--ticket <ticket_id>]` | Inserts one ledger row (seat subscriptions, tools, revenue, fees…); a duplicate (source, ref) is an error |
| `countersign pnl --business <b> --week <YYYY-Www> [--format text]` | The weekly profit and loss: revenue, costs by category, contribution margin, demand counts and by source, cost per signup (ad spend plus market-team model spend over signups, or `no result yet`), and per agent model spend and tickets done |
| `countersign restore-test` | Restores the newest `platform.dump` from R2 into `platform_restore_test`, checks the migrations and businesses, drops it, prints `restore ok <date>` (also the job `backup:restore-test`) |
| `countersign reddit add --business <b> --url <url> --file <path>` | Adds an owner-picked thread to `reddit_inbox` (Telegram: `/thread <business> <url>` with the text on the following lines). Replies `not a reddit thread url`, `subreddit not configured` or `already added` when it adds nothing. |
| `countersign reddit posted <id> [--edited]` | The owner posted the draft (Telegram: `/posted <id> [edited]`): draft `posted`, an L4 `human` pass review, ticket `done`. `<id>` may be the 8-character prefix from the digest. |
| `countersign reddit skip <id>` | The owner skipped the draft (Telegram: `/skip <id>`): draft `skipped`, an L4 fail review with reason `skipped`, ticket `cancelled` |
| `countersign reddit stats --business <b> [--days <n>] [--format json\|text]` | For the last `n` days (default 7): threads scored, drafts created, posted, posted after editing, skipped; signups with `utm_source = reddit` by `utm_campaign`; the 10 pain points seen in the period with the highest count. No model is called. |
Reddit jobs (UTC): `reddit:scan` every 30 minutes (one `reddit_scan` ticket per business with unprocessed pasted threads and no scan in flight). `reddit:digest` every 15 minutes: once per local date, at or after `digest_time`, skips drafts whose thread was pasted more than `fresh_hours` ago (ticket cancelled), then sends a `digest` header (`<n> drafts for <date>`) and one notification per draft, and records a `digests` row. `reddit:learn` Mondays 06:00: the 7-day stats saved as a `report` artifact (no ticket) and sent as a `reddit_weekly` notification.

| Command | Effect |
| --- | --- |
| `countersign assumption add --business <b> --claim <text> --status <measured\|owner_belief\|guess> [--evidence <text>]` | Inserts an assumption; `measured` requires `--evidence` |
| `countersign assumption set <id> --status <status> [--evidence <text>]` | Updates it with the same rule (an existing evidence ref counts) |
| `countersign assumption list --business <b>` | Lists every assumption. Only `measured` ones enter agent contexts, as `- <claim> (evidence: <ref>)` under Measured |
| `countersign do --business <b> <text>` | An `owner_instruction` ticket for `chief` (Telegram: `/do <business> <text>`). Chief classifies it, computes the tier, and for tier 1 or 2 builds the evidence bundle and a pre-mortem and may object once (`OBJECTION <id8>` notification). Otherwise `OK <id8>: <title> (tier <n>)` and it is carried out |
| `countersign proceed <id> [prediction]` | Go ahead despite the objection (Telegram: `/proceed <id> [prediction]`); no model is called |
| `countersign change <id> <text>` | Reject it and give a new instruction instead (Telegram: `/change <id> <text>`) |
| `countersign drop <id>` | Reject it (Telegram: `/drop <id>`) |
| `countersign proposal create --business <b> --actor <agent> --file <json>` | An agent proposal (the fields of an owner instruction except `claims`, `ticket_type`, `repo`). Tier 0: approved. Tier 1: pre-mortem, approved, owner notified. Tier 2: pre-mortem and an approval (`/approve` → approved, `/deny` → rejected). An approved proposal records a decision and executes nothing |
| `countersign decision outcome <proposal_id> --right <chief\|owner\|neither> --note <text>` | Records who was right |
| `countersign scoreboard --business <b>` | Decisions per `right_party`, and those with no outcome yet |
| `countersign experiment start --business <b> --hypothesis <text> --metric <text> --budget-usd <n> --stop-rule <json> [--ticket <id>]` | A running experiment. The stop rule is `{metric, op, value, min_sample, sample, utm_campaign}`: metric `signups`, `spend_musd`, `ctr` or `cost_per_signup_musd`; op `<`, `<=`, `>`, `>=`; sample `impressions`, `clicks`, `signups` or `days` |
| `countersign experiment complete <id> --result <text>` | Completed |
| `countersign experiment restart <id> --reason <text>` | Only for a stopped experiment: a new running row with the same fields; the reason is required |
| `countersign business stop-rule --business <b> --date <YYYY-MM-DD> --budget-usd <n>` | Sets the business stop date and total budget (costs: every ledger category except revenue) |
| `countersign business continue --business <b> --reason <text> --date <YYYY-MM-DD> --budget-usd <n>` | Closes a stop review with a new rule; all three values are required |
| `countersign report daily --business <b>` | A check-in from the Chief of Staff now (Telegram: `/report <business>`) |
| `countersign chief test --file config/agents/chief/evals/pushback.jsonl [--business <b>]` | The pushback test: steps 1, 2, 5, 6 and 7 of an owner instruction for each item, with the item's seed as evidence and purpose `planted`. Writes no platform rows. Prints `{bad_objected, sound_objected, passed}` |
Chief of Staff jobs (UTC): `business:stopcheck` daily 00:20 (opens a stop review on or after the stop date, or when costs reach the stop budget: `business_stop_review` notification; while open, `chief:weekly` skips the business and the publisher refuses `ad_campaign_create` and `ad_budget_raise`). `proposals:expire` daily 00:30 (open proposals past `expires_at` expire; the owner is told). `experiments:check` hourly at :30 (stops a running experiment when its rule holds with enough sample, or its budget is spent; `experiment_stopped` notification). `chief:stepins` every 30 minutes (one `stepins` row per `bounce:`, `failed:` or `stuck:` condition, and a `stepin` ticket for chief that cancels, rewrites or escalates the target). `chief:checkin` every 15 minutes (one `checkin` ticket per business and local date, at or after `digest_time`: yesterday's tickets done per agent, model spend and signups, plus pending approvals and tickets waiting for the owner, summarized in a `checkin` notification). `chief:weekly` Mondays 05:00 (one `weekly_plan` ticket for `chief` in each business that is not paused and has no stop review open; the plan's objectives, tickets and note arrive as a `weekly_plan` notification, with every owner decision older than 14 days that has no outcome).

| Command | Effect |
| --- | --- |
| `countersign ads propose --business <b> --campaign <slug> --daily-usd <n> --days <n> --image <file name> [--angle <text>]` | An `ad_variants` ticket for growth: three variants, each reviewed by L1 and L3 with the `ad_variants` rubric; one experiment for the kept ones; one `ad_campaign_create` request each (slug `<campaign>-v<k>`, starting tomorrow UTC). `--daily-usd` is the daily budget of each variant; the image must be in `config/businesses/<b>/ad_images/` |
| `countersign scorecard --business <b> --week <YYYY-Www> [--format text]` | Five numbers: `contribution_margin` and `cost_per_signup` (from `pnl`), `owner_minutes` (approvals decided, draft decisions, objection replies, escalations and instructions, each times its weight in `audit.yaml`), `review_misses` (latest planted misses for L1 and L3 plus incidents opened in the week) and `model_spend_share` (month-to-date model spend over the business ceiling) |
| `countersign replay --business <b> --ticket-type <t> --call <name> --models <a,b> --efforts <x,y> [--n <N>] [--proposal <id>]` | Runs the newest N eval tasks (default 100) through the incumbent (the call's first escalation step) and each candidate with purpose `replay`; a task passes when the answer parses, every check passes, and the expected keys match or an L1 of another vendor passes. Prints pass rate and mean cost per model and effort, marking a candidate `recommended` within 1 point of the incumbent's pass rate at 80% or less of its cost. For `pull_request` the candidates are seats, each task runs in a scratch worktree at `base_sha` (no push, no pull request), N defaults to 20, and `--proposal` must name an approved proposal. Changes no config |
| `countersign optimize --business <b> --ticket-type <t> --call <name>` | Tries `rounds` rewrites of a workflow call's prompt (purpose `optimizer`) on a minibatch of eval tasks, keeping only rewrites that keep every variable and stay within `max_length_factor`. A winner that passes more eval tasks and loses no `safety` task starts a trial (`data/prompt_candidates/<sha256>.md`); otherwise `no_improvement`. Refuses seat loops, locked prompts (`l1_checker.md`, `l3_review.md`, `premortem.md`, rubrics), fewer than `min_tasks` tasks, and a running trial |
| `countersign prompt export <trial_id>` | Writes a trial's candidate over `config/prompts/<file>` so you can open a pull request; a promoted candidate is used for every ticket until that is merged |
| `countersign evals import --business <b> --file <path>` | Inserts eval tasks in the eval task format with source `hand_labelled`. At most 500 are kept per ticket type and business; past that the oldest that is neither `hand_labelled` nor tagged `safety` is deleted |
| `countersign evals list --business <b> --ticket-type <t>` | Lists the tasks with their tags and source |
| `countersign evals tag <id> <tag>` | Adds a tag. `safety` marks tasks on which no change may lose a pass |
| `countersign warehouse index [--check]` | Validates every `warehouse/utilities/*/card.yaml`, writes `warehouse/index.json` (sorted by name) and upserts `utilities` (new: `trial`; a new version resets `ok_streak` and returns to `trial`). `--check` writes nothing and exits 1 when the index is out of date (CI runs it) |
| `countersign warehouse lib-check <name>@<version>` | Reads the public npm registry and prints `{pass, failures}`: first published over 365 days ago, newest version within 180 days, at least 50,000 downloads last week, an MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause or ISC licence, at most 5 MB unpacked, and no high or critical advisory for that version. Paste a passing result into the pull request that adds a line to `warehouse/allowlist.lock` (a locked path) |
| `countersign mcp-stdio --url <url> --token <token>` | The MCP server a coding seat starts (through `mcp_args` in `seats.yaml`); forwards `find_utility`, `call_utility`, `note_candidate`, `ask`, `propose`, `spawn_batch` and `spawn_status` to the run's tool endpoint on 127.0.0.1, which refuses any other token. Not run by hand |
| `countersign email propose --business <b> --segments <a,b> --brief-file <path>` | A `bulk_email` ticket for growth: one email per segment (never per recipient) written by the fan-out worker, then L2 (sampled), L1 and L3 on the batch, then one `email_send` request. The brief file holds `task`, `good_examples` (3), `bad_examples` (2) and `rubric` |
| `countersign email suppress --business <b> --email <address> --reason <bounce\|complaint\|manual>` | Never email this address again; only its hash is stored |
| `countersign ads pause --business <b> --campaign <slug>` | Asks the publisher to pause one campaign (`ad_campaign_pause`, tier 0) |
| `countersign adbudget set --business <b> --usd <n>` | Sets the monthly ad budget directly, because the owner is acting (Telegram: `/adbudget <business> <usd>`), and sends an `ad_budget` notification with the old and new values. A budget of 0 refuses every campaign |
Warehouse jobs (UTC): `warehouse:health` daily 01:00 (quarantines a utility failing more than `quarantine_fail_share` of its last `quarantine_window` calls once it has `quarantine_min_calls`, with a `Fix or remove utility <name>` ticket; `trial` becomes `stable` after `stable_after_ok_calls` ok calls in a row; unused for `archive_after_days`: `archived`). At the end of a seat run, a diff that adds a script with no `find_utility` call gets a `no_search` audit flag.

Audit jobs (UTC), all inside `audit_tuning_monthly_cap_musd` (past it, a job is deferred to the 1st of next month and `deferred:run`, daily 04:30, starts it): `audit:weekly` Sundays 04:00 (up to `sample_runs_per_agent` runs per agent from the last 7 days, seeded by the ISO week, each scored by the auditor; a `report` artifact and an `audit_weekly` notification with the scorecard and the mistake codes; a missed bad run becomes an `audited` eval task; the auditor changes nothing). Trials: while a trial runs, tickets selected by the hash rule (its `share_percent`) use the candidate; a run passes when the call succeeded at its first escalation step. Every 20 candidate runs, a candidate more than `rollback_drop_points` below the incumbent is rolled back; at `min_candidate_runs` it is promoted if at least as good, else rolled back. Either sends a `prompt_trial` notification. Shadow: when `shadow` is set in `audit.yaml`, that call on a share of tickets (by the hash of the ticket ID) also runs the challenger with purpose `shadow`; its output is never used, a `shadow_results` row is kept, and a task where only one passed becomes a `shadow` eval task. `audit:planted` Sundays 05:00 (the planted test for L1 and L3; a failure opens a `merge` incident, which freezes merges until you resolve it).

Ads jobs (UTC): `ads:hourly` at minute 20, for each business with an active campaign: syncs stats through the publisher (`POST /v1/ads/sync`; three failures in a row send `ads_sync_failed`); pauses every campaign (as the system) once the month's spend reaches `pause_at_budget_share` of the budget (`ads_paused_budget`); otherwise applies the click-rate and cost-per-signup rules to each experiment's campaigns, never pausing an experiment's last one; and writes one `ad_spend` ledger row per campaign day before today. `experiments:check` also pauses the active campaigns of an experiment it stops.
