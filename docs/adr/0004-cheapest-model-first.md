---
title: '0004: Start every call on the cheapest model that could do it'
---

# 0004. Start every call on the cheapest model that could do it

## Status

Accepted.

## Context

Defaulting to the strongest model is simple and expensive. Most calls (scoring
a thread, checking a format) do not need it.

## Decision

Each model call in a workflow has an escalation list, cheapest first. The call
moves up a step only when the answer fails its JSON schema, the ticket type's
L0 checks or the workflow's validation. Reviewer feedback can send a draft one
step up. Coding seats escalate the same way across seats and effort levels.

## Consequences

- Cost tracks difficulty instead of the default model's price.
- Every rejected attempt is in the ledger, so a step that is rarely good enough
  shows up in the data. Replay and shadow runs test cheaper lists before they
  are adopted.
- An escalation list must be ordered by the person who writes it; config check
  validates the models but not the order.
