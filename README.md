<h1 align="center">Countersign</h1>

<p align="center">
  <strong>Every agent action needs a second signature.</strong><br/>
  A self-hosted control layer for AI agent teams: every merge, email, deploy and
  ad dollar is reviewed, gated and cost-capped before it happens.
</p>

<p align="center">
  <a href="https://github.com/mhashirhassan22/countersign/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/mhashirhassan22/countersign/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-blue.svg"></a>
  <img alt="Node.js 22" src="https://img.shields.io/badge/node-22-339933.svg">
  <img alt="PostgreSQL 16" src="https://img.shields.io/badge/postgres-16-336791.svg">
</p>

<p align="center">
  <a href="https://mhashirhassan22.github.io/countersign/">Documentation</a> ·
  <a href="#try-it-in-two-minutes">Try the demo</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/comparison.md">Countersign and Paperclip</a>
</p>

<p align="center">
  <img alt="countersign demo: a rejected draft is rewritten, a merge is refused without review records, and a spend ceiling refuses the next call" src="docs/public/demo.gif" width="800">
</p>

<p align="center">
  <a href="https://mhashirhassan22.github.io/countersign/blog/why-agents-shouldnt-hold-the-keys">Why your AI agents shouldn't hold the keys</a>
</p>

---

AI agents are good enough to open pull requests, draft replies, write emails
and run ad experiments. The hard part is letting them do it without merging
broken code, posting spam, emailing the wrong list or burning through a model
budget overnight.

Countersign runs a small team of agents (Engineer, Growth, Chief of Staff) for
one or many businesses, and puts every outside action behind one rule:

> **An agent can propose anything. Only the publisher can act, and it refuses
> any action without passing review records for that exact output.**

## What that looks like

This is real output from `countersign demo`, which runs the actual workflows,
reviewers, publish gate and cost ledger with a simulated model:

```text
→ Growth drafts a reply; every draft goes through L0 checks and an L1 review
           written by            outcome
  draft 1  haiku-5.5@low         L0 sub_rules: the subreddit does not allow links, and the reply contains one
  draft 2  haiku-5.5@medium      L0 pass, L1 fail (gpt-6-luna): Generic advice that does not answer how to price with three customers
  draft 3  gpt-6.1-terra@medium  L0 pass, L1 pass (haiku-5.5)

→ Engineer opened PR #1 for ticket 0ac5a4ed and asks to merge
  ✗ refused: missing_reviews:L0,L1,L3
→ The review ladder runs … every level passes
→ The merge request again
  ✓ executed: PR #1 merged, commit status set

→ PR #2 changes a database migration. Every review passed.
  … awaiting_owner: a migration is tier 2 (hard to undo), so it waits for you

→ You lower the Growth agent ceiling to $0.001 for the rest of the month
  ✗ the next Growth call is refused before it reaches a provider: ceiling_reached
```

## How it works

- **A review ladder, computed by code.** L0 deterministic checks (tests, lint,
  secrets, personal data, link and subreddit rules), L1 and L3 model reviewers
  **from a different vendor than the author**, L2 sampled review for bulk work,
  and L4 sign-off by you for anything irreversible. Reviews are recorded against
  the output's SHA-256, so a changed output needs new reviews.
  [More](docs/concepts/review-ladder.md)
- **A publish gate that holds the keys.** Only the publisher has the credentials
  to merge, deploy, send email or spend on ads. It checks incidents, unread
  owner comments, the risk tier and the review records, then executes, asks you,
  or refuses. Trust is earned per action type and reset by any incident.
  [More](docs/concepts/publish-gate.md)
- **Cheapest model first, through one gateway.** Every model call goes through
  `llm-proxy` and starts on the cheapest model in its escalation list. It moves up
  only when the answer fails its schema or checks. Business, team and agent
  ceilings are checked **before** every call, and every call is costed in
  integer micro-dollars. [More](docs/concepts/models-and-cost.md)
- **Coded workflows, not wandering loops.** Repetitive work (scoring Reddit
  threads, drafting replies, ad variants, segment emails) runs as fixed steps
  with one model call each: cheap, testable and replayable. Coding agents (Codex
  CLI, or any CLI you add) handle code changes inside a sandboxed git worktree.
- **It checks its own reviewers.** Weekly planted-bug tests freeze merges when the
  reviewers start missing things. Eval sets, model replay, shadow runs and
  prompt trials show when a cheaper model or a better prompt would do.
  [More](docs/concepts/audit-and-tuning.md)

```mermaid
flowchart LR
  T[Ticket] --> W[worker<br/>runs the agent]
  W -- every model call --> P[llm-proxy<br/>ceilings · routing · ledger] --> M{{Models}}
  W -- output --> R[Review ladder<br/>L0 · L1 · L2 · L3]
  W -- publish request --> G[publisher<br/>the gate]
  R -. review records .-> G
  G -- tier 2 --> O([You: /approve])
  G -- passes --> X{{GitHub · email · ads · deploy}}
```

## Try it in two minutes

No API keys, nothing leaves your machine:

```bash
git clone https://github.com/mhashirhassan22/countersign.git
cd countersign
docker compose -f docker-compose.demo.yml run --rm demo
```

Or with Node.js 22 and a local Postgres:
`pnpm install && DATABASE_URL=postgres://… pnpm countersign demo`.

## Run it for real

```bash
cp .env.example .env    # set POSTGRES_PASSWORD and OPENROUTER_API_KEY
docker compose up -d
docker compose run --rm worker countersign business create --slug demo
docker compose run --rm worker countersign ceiling set --business demo --all-levels --usd 20
```

Then give an agent work: paste a Reddit thread for the Growth agent, or a ticket
for the Engineer. Telegram, GitHub, email, Cloudflare and Paperclip are each
switched on by adding their keys. See
[Getting started](docs/getting-started.md).

## What is included

| Area                | What you get                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| **Engineer**        | Pull requests from a coding seat in a sandboxed worktree; tests and lint run by the harness; cross-vendor L1 and L3; merges through the gate; migrations need your approval |
| **Reddit desk**     | Scores threads you paste for fit and pain point, drafts helpful replies within each subreddit's rules, daily digest; **you post**, never the agent |
| **Ads desk**        | Three reviewed variants per idea, experiments with stop rules, a monthly budget enforced in code that only you can raise |
| **Bulk email**      | One email per segment, sampled and reviewed, signed unsubscribe links, suppression list, sending through Resend |
| **Chief of Staff**  | Weekly plans from measured results, daily check-ins, step-ins on stuck tickets, and evidence-based pushback on your own instructions, with a scoreboard of who was right |
| **Fan-out**         | Bulk work handed to cheap single-shot workers with a pilot and a sampled review                           |
| **Warehouse**       | Tested utilities agents must search before writing new scripts, with a contribution gate and a dependency allowlist |
| **Cost and demand** | Per-call ledger, P&L by week, UTM-attributed signups from a waitlist page on Cloudflare                   |
| **Operations**      | Docker Compose, Postgres, nightly backups to R2 with monthly restore tests, Telegram or CLI for everything |

Tickets live in the built-in control plane, or in
[Paperclip](docs/guides/paperclip.md) if you want its board and UI.

## Countersign and Paperclip

[Paperclip](https://github.com/paperclipai/paperclip) orchestrates agent
companies: org charts, heartbeats, tickets, budgets and a polished UI.
Countersign is narrower and stricter. It decides whether an agent's output may
leave the building, holds the credentials so the agent cannot act around that
decision, and stops spend before the call rather than after it. They work
together: Countersign can keep its tickets in Paperclip.
[Full comparison](docs/comparison.md)

## Status

Countersign is young (0.x). It is built to run on a single small server, and the
configuration format may still change between minor versions.

- **Implemented and tested:** the review ladder, publish gate, model gateway and ceilings, the
  Engineer's pull-request loop, the Reddit desk, the Chief of Staff, fan-out,
  the warehouse, audit and tuning. Covered by more than 320 tests against a real
  Postgres.
- **Not yet:** the Reddit Ads API adapter is a stub that refuses every call
  ([ADR 0007](docs/adr/0007-reddit-ads-adapter.md)). The rest of the ads desk is
  implemented and tested against a fake ad platform.
- **No web UI.** You work through the CLI and Telegram, or use Paperclip's UI.

## Documentation

- [Getting started](docs/getting-started.md) ·
  [Architecture](docs/architecture.md) ·
  [Deploying](docs/guides/deploy.md) ·
  [CLI reference](docs/reference/cli.md) ·
  [Configuration](docs/reference/configuration.md) ·
  [Decision records](docs/adr/README.md)

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers the
development setup, the checks CI runs, and the protected paths that need a
maintainer's sign-off. Good places to start are issues labelled
[`good first issue`](https://github.com/mhashirhassan22/countersign/labels/good%20first%20issue).

Report security problems privately: see [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)
