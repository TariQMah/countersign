---
title: '0010: Coded workflows over open agent loops'
---

# 0010. Coded workflows over open agent loops

## Status

Accepted.

## Context

An open agent loop can wander: it chooses its own steps, the number of calls is
unbounded, and two runs of the same task differ. That is worth it for writing
code. It is waste for scoring a Reddit thread.

## Decision

Repetitive work runs as coded workflows: fixed steps, one model call per step,
each with its own prompt template, JSON schema, checks and escalation list.
Agent loops are kept for the Engineer's coding seats and the Chief of Staff's
planning. Frameworks are not used where a few lines of code do the job.

## Consequences

- Workflows are cheap, testable with a fake model, and replayable on eval sets.
- Adding a capability means writing a workflow, not a prompt.
