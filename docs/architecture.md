---
title: 'Architecture'
description: 'How Countersign''s services, review ladder, publish gate and model gateway fit together, and why agents never hold the credentials that change the outside world.'
---

# Architecture

Countersign runs on one small server as a handful of containers that share a
Postgres database. The design rests on one rule:

> **An agent can propose anything, but only the publisher can act, and the
> publisher refuses any action that lacks its review records.**

Everything else follows from that rule: where credentials live, how models are
called, how work is reviewed and how spend is capped.

```mermaid
flowchart TB
  owner([You: CLI or Telegram])
  tickets[(Tickets: built-in or Paperclip)]
  worker[worker: runs the agents]
  proxy[llm-proxy: ceilings, routing, ledger]
  pub[publisher: the gate, holds the credentials]
  models{{Model providers via OpenRouter}}
  world{{GitHub, email, ads, Cloudflare}}

  owner -->|tickets, comments| tickets
  tickets --> worker
  worker -->|every model call| proxy --> models
  worker -->|publish request| pub
  pub -->|only with passing reviews| world
  pub -->|tier 2: approval| owner
```

The `scheduler` creates tickets on a timetable (scans, check-ins, audits,
backups), and the `notifier` carries digests and approvals to Telegram. Every
service records into the same Postgres database.

## Services

| Service     | What it does                                                                                    | Holds                                                   |
| ----------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `worker`    | Picks eligible tickets, runs agents (coded workflows and coding seats), records artifacts       | A GitHub token that can push branches and open PRs only |
| `llm-proxy` | The only path to a model: routing, data-class rules, spend ceilings, cost ledger                | `OPENROUTER_API_KEY`                                    |
| `publisher` | The gate in front of every outside action: merge, deploy, email, ads, approvals                 | The GitHub merge token, Cloudflare, email and ads keys  |
| `scheduler` | Scheduled jobs: scans, digests, check-ins, ads sync, audits, backups                            | Cloudflare and R2 keys for analytics and backups        |
| `notifier`  | Sends notifications to Telegram and turns owner replies (`/approve`, `/posted`) into commands   | The Telegram bot token                                  |
| `migrate`   | Applies database migrations once at start-up                                                    | Nothing                                                 |
| `postgres`  | Every record: tickets (built-in mode), runs, artifacts, reviews, approvals, ledger, evals       |                                                         |

Each service receives only its own environment variables. Agents run inside the
worker and never see a provider key; coding seats run with a restricted
environment and no network inside their sandbox.

## The life of a ticket

1. **A ticket is created**: by you (`countersign ticket create`, `countersign do`), by a
   scheduled job (for example `reddit:scan`), or by another agent through a
   proposal. Its front matter names the ticket type, repository, goal and
   definition of done.
2. **The dispatcher picks it up.** Every minute it starts a run for each unpaused
   agent with an eligible ticket, up to `max_concurrent_runs`.
3. **The run builds its context** in a fixed order: the agent's charter, the
   business facts, measured assumptions, the agent's notes, the playbook for the
   ticket type, the ticket, and the last 20 comments. It records what the agent
   has read, so a comment added later blocks the next publish until it is read.
4. **The agent works.** Most ticket types are
   [coded workflows](concepts/agents-and-tickets.md#workflows-and-seats): fixed steps
   with one model call each. Code changes run in a coding seat (Codex, Claude
   Code or an API model) inside a git worktree.
5. **Every model call goes through the proxy**, starting on the cheapest model in
   the call's escalation list and moving up only when the answer fails its schema
   or its checks. See [Models and cost](concepts/models-and-cost.md).
6. **Outputs become artifacts** (diffs, drafts, emails) with a SHA-256, and the
   [review ladder](concepts/review-ladder.md) records reviews against that hash.
7. **The agent asks the publisher to act.** The
   [publish gate](concepts/publish-gate.md) checks idempotency, incidents, unread
   messages, the risk tier, the review records and the trust mode, then executes,
   asks you, or refuses.
8. **Everything is recorded**: run steps, tokens, cost per call, reviews,
   decisions and outcomes, in Postgres.

## Why the pieces are split this way

- **Credentials follow the gate.** Merging, sending and spending need keys that
  only the publisher has, so a confused or prompt-injected agent cannot act
  around the review records. See [ADR 0003](adr/0003-publisher-holds-the-keys.md).
- **One model gateway.** Because every call passes through `llm-proxy`, models are
  swappable by config, every dollar is attributed to a business, team, agent and
  ticket, and ceilings are enforced before a call rather than reconciled after.
  See [ADR 0002](adr/0002-one-model-gateway.md).
- **Coded workflows over open agent loops.** Repetitive work (scoring threads,
  drafting replies, writing ad variants) runs as fixed steps that are cheap,
  testable and replayable. Only the Engineer's coding work and the Chief of
  Staff's planning run as agent loops. See
  [ADR 0010](adr/0010-coded-workflows-over-agent-loops.md).
- **Tickets are pluggable.** The built-in control plane keeps tickets in Postgres.
  [Paperclip](guides/paperclip.md) can be used instead for its board, org chart
  and UI; Countersign only needs six operations from it.

## Code map

| Path                  | Responsibility                                                          |
| --------------------- | ----------------------------------------------------------------------- |
| `src/harness/`        | Runs: ticket selection, context, workflow `ctx`, seats, escalation      |
| `src/llmproxy/`       | The model gateway: request validation, ceilings, routing, cost          |
| `src/review/`         | L0 checks, model reviewers (L1, L3), required levels, artifacts         |
| `src/publisher/`      | The gate (`publish.ts`), approvals and the action handlers              |
| `src/workflows/`      | Coded workflows: Reddit scan and draft, ad variants, bulk email         |
| `src/chief/`          | Chief of Staff: owner instructions, pushback, weekly plans, experiments |
| `src/fanout/`         | Bulk work handed to cheap single-shot workers, with sampled review      |
| `src/warehouse/`      | Reusable utilities agents search and call instead of rewriting          |
| `src/audit/`          | Weekly audits, eval sets, replay, shadow runs, prompt trials            |
| `src/scheduler/`      | Job definitions and the cron runner                                     |
| `src/controlplane/`   | The ticket port, the built-in implementation and the Paperclip adapter  |
| `src/testing/`        | Fakes for every outside service, used by tests and the demo             |
| `config/`             | Agents, prompts, rubrics, model catalog, tiers, per-business settings   |
| `db/migrations/`      | Schema, applied in order by `countersign migrate`                       |
