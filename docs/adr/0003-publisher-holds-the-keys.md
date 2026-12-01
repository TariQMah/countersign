---
title: '0003: The publisher holds the keys, and checks reviews first'
---

# 0003. The publisher holds the keys, and checks reviews first

## Status

Accepted.

## Context

A review that an agent can skip is advice, not a control. Prompt injection,
model mistakes and plain bugs can all lead an agent to act without review if it
holds the credentials to act.

## Decision

Credentials that change the outside world (merge, deploy, email, ad spend)
live only in the `publisher`. Agents send publish requests. The publisher
refuses any request whose required review levels lack a passing review for the
artifact's exact SHA-256. It also refuses frozen action types and requests made
before the agent read the latest comments. It asks the owner for tier 2 actions
and for action types without earned trust. The worker's GitHub token can push
branches and open pull requests, but cannot merge.

## Consequences

- Safety does not depend on the agent following instructions.
- Every action has a stored request, decision and outcome.
- Adding a new kind of action means writing a publisher handler, which is
  deliberate friction.
