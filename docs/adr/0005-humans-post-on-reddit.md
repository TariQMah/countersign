---
title: '0005: A human posts every Reddit reply'
---

# 0005. A human posts every Reddit reply

## Status

Accepted.

## Context

Community channels punish automated posting, and a reply posted under the owner's
name is the owner's speech.

## Decision

The `reddit_draft` ticket type has `human_posts: true` and no action type, so no
publish request for it can exist. Drafts arrive in a daily digest; the owner
posts by hand and records `/posted` or `/skip`, which is stored as the L4
review. Thread text is `data_class: reddit` and only reaches models that do not
train on inputs.

## Consequences

- The agent cannot post, whatever its prompt says.
- The owner's minutes are counted in the scorecard, so the cost of this choice
  is visible.
