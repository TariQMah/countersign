---
title: 'Audit and tuning'
description: 'Weekly run audits, planted-bug tests for the reviewers, eval sets, model replay, shadow runs and prompt trials that keep an AI agent team cheap and correct over time.'
---

# Audit and tuning

Reviews catch bad outputs one at a time. This layer asks whether the system as a
whole is getting better or worse, and whether it could do the same work for less.
All of it runs inside its own monthly cap (`audit_tuning_monthly_cap_musd`). Past
the cap, jobs are deferred to the next month, and nothing else is paused.

## Weekly audit

`audit:weekly` (Sundays) samples up to `sample_runs_per_agent` runs per agent from
the past week. An auditor model scores each one against a list of mistake codes,
and the result arrives as a report with the week's scorecard. A bad run the
reviewers missed becomes an `audited` eval task. The auditor changes nothing by
itself.

## Planted tests for the reviewers

`audit:planted` (Sundays) sends 120 planted pull requests through L1 and L3.
Some are clean; others carry seeded bugs, secrets or scope violations. A level
that misses more than three bad ones or blocks more than three good ones fails.
The failure opens a `merge` incident, and merges stay frozen until you resolve
it. Run it by hand with:

```bash
countersign planted run --business demo --level L1 --ticket-type pull_request
```

## Scorecard

`countersign scorecard --business demo --week 2026-W49` prints five numbers:

| Metric                | Meaning                                                                |
| --------------------- | ---------------------------------------------------------------------- |
| `contribution_margin` | Revenue minus variable costs for the week                              |
| `cost_per_signup`     | Ad spend plus marketing model spend, over signups                      |
| `owner_minutes`       | Your time: approvals, draft decisions, objection replies, escalations  |
| `review_misses`       | Planted-test misses for L1 and L3, plus incidents opened               |
| `model_spend_share`   | Month-to-date model spend over the business ceiling                    |

## Eval sets

Each ticket type keeps up to 500 eval tasks: an input, the expected keys of the
answer, and tags. They come from hand-labelled imports
(`countersign evals import`), from audits, and from shadow runs. Tag the tasks
that must never regress with `safety`; they are never pruned and no change may
lose one.

## Replay: would a cheaper model do?

```bash
countersign replay --business demo --ticket-type reddit_draft --call draft \
  --models gpt-6-luna,haiku-5.5 --efforts low --n 100
```

This runs the newest N eval tasks through the current first step and each
candidate. It prints pass rate and mean cost, and marks a candidate
`recommended` when it is within one point of the incumbent's pass rate at 80% or
less of its cost. It changes no config; you edit the escalation list in a pull
request.

## Shadow runs

Set `shadow` in `config/audit.yaml` and a share of real tickets also run a
challenger model on one call. The challenger's output is never used. Each
comparison is stored, and every task where only one of the two passed becomes
an eval task.

## Prompt trials

```bash
countersign optimize --business demo --ticket-type reddit_draft --call draft
```

This tries rewrites of a workflow prompt on a minibatch of eval tasks. A winner
that passes more tasks and loses no `safety` task starts a trial on a share of
real tickets. It is promoted or rolled back automatically, with a notification.
`countersign prompt export <trial>` writes the promoted prompt into
`config/prompts/` so you can open a pull request. Reviewer prompts and rubrics
are protected and are never optimised.
