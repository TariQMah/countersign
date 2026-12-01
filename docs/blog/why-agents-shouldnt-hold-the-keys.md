---
title: "Why your AI agents shouldn't hold the keys"
description: 'Why Countersign puts a publish gate, reviewers from another vendor and spend ceilings between an AI agent and the outside world, and what each one stops.'
---

# Why your AI agents shouldn't hold the keys

_1 December 2026_

AI agents are good enough to open pull requests, draft replies, write emails and
run ad experiments. That is the easy half. The hard half is letting them do it
without merging broken code, posting spam, emailing the wrong list or spending
a month of model budget overnight.

Most setups answer with a better prompt: "be careful", "double-check your
work", "never email more than 50 people". A prompt is a request. It is not a
control. The agent that ignores it holds the same credentials as the agent that
follows it.

Countersign takes the opposite view. **An agent can propose anything. Only one
process can act, and that process refuses anything without a review record for
the exact output.** Three decisions follow from that.

## 1. The agent never holds the keys

The GitHub token that can merge, the email API key, the ad platform keys and the
deploy token live in one process: the publisher. Agents do not get them, so a
confused or manipulated agent has nothing to misuse.

An agent that wants to merge sends a publish request. The publisher checks open
incidents, unread owner comments, the action's risk tier and the review records,
then does one of three things: executes, asks you, or refuses. In the demo, the
first merge request comes back as

```text
✗ refused: missing_reviews:L0,L1,L3
```

because nothing has reviewed the diff yet. The same request succeeds once the
reviews exist, and a migration, which is hard to undo, still waits for your
`/approve`.

Review records are tied to the SHA-256 of the output. Change a character after
review and the old reviews no longer count.

## 2. Reviewers come from another vendor

A model reviewing its own work shares its blind spots. Countersign's model
reviewers (L1 and L3) must come from a different vendor than the one that wrote
the output. Cheap, deterministic checks (L0: tests, lint, secrets, personal
data, link and subreddit rules) run first, so a model is never asked to spot
something a regex can.

The demo shows both. A Reddit reply that linked to the product in a subreddit
that bans links is rejected by an L0 check before any reviewer sees it. The next
draft is clean but vague, and a reviewer from a different vendor fails it. The
third draft, written with the reviewer's reasons as feedback, passes.

Reviewers can drift too, so planted-bug tests run weekly. If the reviewers start
missing planted bugs, merges freeze.

## 3. Spend stops before the call, not after the invoice

Every model call goes through one gateway. Business, team and agent ceilings are
checked **before** the call and the cost is recorded after it, in integer
micro-dollars. When the Growth agent's ceiling is lowered in the demo, the next
call is refused before it reaches a provider:

```text
✗ the next Growth call is refused before it reaches a provider: ceiling_reached
```

The agent is paused and you are told. The other agents keep working inside their
own ceilings. A dashboard that tells you what you overspent is a report. A
ceiling that refuses the call is a control.

## What this costs you

Honest trade-offs:

- **More moving parts.** A gateway, a publisher and a review ladder are more to run than
  a script with an API key. Countersign ships as one Docker Compose stack with
  Postgres, and `countersign demo` runs the whole loop with no keys.
- **Slower irreversible actions.** Tier 2 actions wait for a human. That is the point, and trust
  is earned per action type, so routine actions stop asking over time. Any
  incident resets it.
- **Reviews cost money.** Reviews use the cheapest model that passes, and the
  ledger shows what they cost.

## Try it

No API keys, and nothing leaves your machine:

```bash
git clone https://github.com/mhashirhassan22/countersign.git
cd countersign
docker compose -f docker-compose.demo.yml run --rm demo
```

Then read how [the publish gate](/concepts/publish-gate) and
[the review ladder](/concepts/review-ladder) work, or how
Countersign [compares with Paperclip](/comparison).
