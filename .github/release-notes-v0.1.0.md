# Countersign v0.1.0

The first public release. Countersign is a self-hosted control layer for AI agent
teams: every merge, email, deploy and ad dollar an agent proposes is reviewed,
gated and cost-capped before it happens.

**Try it in two minutes, no API keys:**

```bash
docker compose -f docker-compose.demo.yml run --rm demo
```

## What's in it

- **Review ladder (L0 to L4).** Deterministic checks, model reviewers from a
  different vendor than the author, sampled review for bulk work, and your
  sign-off for anything irreversible. Reviews are tied to the output's SHA-256.
- **Publish gate.** Only the publisher holds the keys to merge, send, deploy or
  spend. It refuses anything without passing review records, and trust is earned
  per action type.
- **Model gateway.** Cheapest model first, escalation lists, and business, team
  and agent spend ceilings checked before every call.
- **Agents and workflows.** Engineer (pull-request loop with coding seats),
  Growth (Reddit desk, ads, email) and Chief of Staff, running coded workflows.
- **Operations.** Ledger and P&L, weekly planted-bug audits, replay and shadow
  runs, nightly backups with restore tests.
- **Built-in control plane in Postgres.** Paperclip is optional.

Read [Why your AI agents shouldn't hold the keys](https://mhashirhassan22.github.io/countersign/blog/why-agents-shouldnt-hold-the-keys),
or the [documentation](https://mhashirhassan22.github.io/countersign/).

**Known limit:** the Reddit Ads adapter is still a stub.

Requires Node.js 22 and PostgreSQL 16 (or Docker). MIT licence.
