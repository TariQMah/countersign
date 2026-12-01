---
title: 'Built-in workflows'
description: 'The workflows Countersign ships: a Reddit demand desk where humans post, budget-capped ad experiments, segmented bulk email, the Chief of Staff''s planning loop, and fan-out for bulk work.'
---

# Built-in workflows

Each workflow is a coded sequence of model calls, checks and reviews. Each ends
either in a record for you to act on, or in a publish request the
[gate](publish-gate.md) decides.

## Reddit desk (Growth)

Finds people describing the problem your product solves and drafts genuinely
helpful replies. **The agent never posts**: Reddit is a human-posts channel.

1. You paste a thread: `/thread demo <url>` in Telegram with the text below it, or
   `countersign reddit add --business demo --url <url> --file thread.txt`. Only
   subreddits configured in `reddit.yaml` are accepted.
2. `reddit:scan` (every 30 minutes) opens a `reddit_scan` ticket. Growth scores
   each thread for fit (1 to 5) and tags the pain point. Thread text is
   `data_class: reddit`, so it only reaches models that do not train on inputs.
3. Threads at or above `min_fit` become `reddit_draft` tickets, at most
   `drafts_per_day`. Each draft passes the subreddit's rules (`sub_rules`), the
   link policy, length and banned-claims checks, then a cross-vendor L1 review.
4. `reddit:digest` sends one digest a day at `digest_time`. Drafts for threads
   older than `fresh_hours` are skipped.
5. You post the ones you like and reply `/posted <id>` (or `/posted <id> edited`),
   or `/skip <id>`. Your decision is the L4 review.
6. `reddit:learn` (Mondays) reports threads, drafts, posts, signups by campaign
   and the top pain points. Links in drafts carry UTM tags, so signups are
   attributed.

`countersign demo` walks through this flow with a simulated model.

## Ads desk (Growth)

Runs small, budget-capped ad experiments.

- `countersign ads propose --business demo --campaign spring --daily-usd 5
  --days 3 --image hero.png` asks Growth for three variants. Each is reviewed
  (L1 and L3, with the `ad_variants` rubric) and becomes one
  `ad_campaign_create` request inside one experiment.
- **The budget is enforced in code.** A campaign is refused if this month's
  spend, plus what running campaigns will still spend, plus the new campaign
  would exceed the monthly ad budget. Only you can raise the budget
  (`countersign adbudget set` or `/adbudget`), and that is a tier 2 action.
- `ads:hourly` syncs stats and pauses every campaign at `pause_at_budget_share`
  of the budget. It also pauses variants by click rate and cost per signup, but
  never an experiment's last running variant.

> The Reddit Ads API adapter is not implemented yet. It refuses every call with
> `not_configured`, so nothing can spend by accident. Everything around it is
> implemented and tested against a fake ad platform. See
> [ADR 0007](../adr/0007-reddit-ads-adapter.md) if you want to build it.

## Bulk email (Growth)

`countersign email propose --business demo --segments recent_7d --brief-file
brief.yaml` writes **one email per segment, never one per recipient**. The brief
holds the task, three good examples, two bad ones and a rubric. The batch goes
through sampled L2, then L1 and L3, then one `email_send` request. Sends go
through Resend, include a signed unsubscribe link, respect suppressions and a send rate,
and the writing runs off-peak, when worker models are cheaper. A send that would take the past seven days above `human_above_7d` recipients needs your
approval.

## Chief of Staff

| Job             | When                    | Does                                                                                     |
| --------------- | ----------------------- | ---------------------------------------------------------------------------------------- |
| `chief:weekly`  | Mondays 05:00 UTC       | A weekly plan from measured results: objectives and tickets, plus owner decisions older than 14 days with no recorded outcome |
| `chief:checkin` | Daily at `digest_time`  | Yesterday's tickets done, spend and signups, plus what waits for you                     |
| `chief:stepins` | Every 30 minutes        | Steps in on tickets that bounce, fail or stall: cancel, rewrite or escalate               |
| `experiments:check` | Hourly              | Stops experiments whose stop rule holds with enough sample, or whose budget is spent     |
| `business:stopcheck` | Daily              | Opens a stop review when the business reaches its stop date or budget                    |

Owner instructions (`countersign do`) and the pushback rule are described in
[Agents, tickets and runs](agents-and-tickets.md#owner-instructions-and-pushback).
Assumptions are tracked as `measured`, `owner_belief` or `guess`. Only measured ones, each with its evidence, enter agent contexts.

## Fan-out

An agent with a large batch of uniform work (one email per segment, one summary
per row) hands it to cheap single-shot **workers** instead of doing it in its own
loop:

1. **Pilot.** The first `pilot_size` items run, and a stronger model reviews them
   (L2 pilot). If the pilot fails, nothing else runs.
2. **Run.** The rest run with up to `concurrency` workers in parallel, on the
   `default_worker_escalation` list, with the ticket type's checks on every item.
3. **Sample.** L2 reviews a random sample (`sample_size`, or
   `sample_size_sensitive` for sensitive types). Failed items are rerun at most
   `max_reruns` times. The batch is rejected if more than `max_failed_share`
   still fails.
4. **Own it.** The agent that spawned the batch owns the accepted result, and the
   normal L1 and L3 reviews and publish gate still apply.
