---
layout: home
title: 'Countersign — review-gated, cost-capped AI agent teams'
titleTemplate: false
description: 'Open-source, self-hosted control layer for AI agent teams. Every merge, email, deploy and ad dollar an agent proposes is reviewed by models from another vendor, gated by the process holding the keys, and capped before the call.'

hero:
  name: Countersign
  text: Every agent action needs a second signature.
  tagline: A self-hosted control layer for AI agent teams. Agents propose merges, emails, deploys and ad spend; Countersign reviews each one with models from another vendor, holds the keys, and caps the cost before the call.
  image:
    src: /logo.svg
    alt: Countersign
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: How it works
      link: /architecture
    - theme: alt
      text: View on GitHub
      link: https://github.com/mhashirhassan22/countersign

features:
  - title: Reviews computed by code
    details: Deterministic checks, cross-vendor model reviewers, sampled review for bulk work and your sign-off for anything irreversible. Recorded against the output's SHA-256.
    link: /concepts/review-ladder
    linkText: The review ladder
  - title: The gate holds the keys
    details: Only the publisher can merge, deploy, send email or spend on ads, and it refuses any action without its review records. A confused agent cannot act around it.
    link: /concepts/publish-gate
    linkText: The publish gate
  - title: Spend stopped before the call
    details: Every model call goes through one gateway that checks business, team and agent ceilings first, and starts on the cheapest model that could do the job.
    link: /concepts/models-and-cost
    linkText: Models and cost
  - title: Workflows, not wandering loops
    details: Reddit drafts, ad variants and segment emails run as fixed steps with one model call each. Coding agents work in a sandboxed git worktree.
    link: /concepts/agents-and-tickets
    linkText: Agents and runs
  - title: It audits its own reviewers
    details: Planted bugs test the reviewers every week and freeze merges when they slip. Replay, shadow runs and prompt trials find cheaper models and better prompts.
    link: /concepts/audit-and-tuning
    linkText: Audit and tuning
  - title: Runs on one small server
    details: Docker Compose and Postgres. The demo needs no API keys; a real instance starts with two settings. Works alone or with Paperclip as the ticket board.
    link: /getting-started
    linkText: Getting started
---

## See it in two minutes

No API keys, nothing leaves your machine. The demo runs the real workflows,
reviewers, publish gate and cost ledger with a simulated model:

```bash
git clone https://github.com/mhashirhassan22/countersign.git
cd countersign
docker compose -f docker-compose.demo.yml run --rm demo
```

```text
→ Growth drafts a reply; every draft goes through L0 checks and an L1 review
           written by            outcome
  draft 1  haiku-5.5@low         L0 sub_rules: the subreddit does not allow links, and the reply contains one
  draft 2  haiku-5.5@medium      L0 pass, L1 fail (gpt-6-luna): Generic advice that does not answer the question
  draft 3  gpt-6.1-terra@medium  L0 pass, L1 pass (haiku-5.5)

→ Engineer opened PR #1 and asks to merge
  ✗ refused: missing_reviews:L0,L1,L3
→ The review ladder runs … every level passes
  ✓ executed: PR #1 merged, commit status set

→ PR #2 changes a database migration
  … awaiting_owner: a migration is tier 2 (hard to undo), so it waits for you

→ You lower the Growth agent ceiling to $0.001
  ✗ the next Growth call is refused before it reaches a provider: ceiling_reached
```

## Who it is for

- **Solo founders and small teams** who want agents to ship code, find demand
  and run small experiments without handing them the company credit card.
- **Engineers building agent systems** who need a reference design for review
  gates, credential isolation, model escalation and spend ceilings.
- **Paperclip users** who want stricter review and spend controls behind their
  agent board. [Countersign and Paperclip](/comparison).
