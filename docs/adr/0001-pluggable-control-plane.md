---
title: '0001: Tickets behind a port, with Paperclip optional'
---

# 0001. Tickets behind a port, with Paperclip optional

## Status

Accepted.

## Context

Agents need a ticket store: assignment, a comment thread, and a status the
owner can see. Paperclip provides all of this with a good UI, but it requires
its own Node.js 24 server and database, and it was a young project when
Countersign started.

## Decision

Countersign talks to tickets only through a six-method `ControlPlane` port
(`src/controlplane/port.ts`): create, get, list assigned, add comment, list
comments, mirror status. Two implementations ship. A built-in one in Postgres is
the default. A Paperclip adapter is used when `CONTROL_PLANE_URL` is set. All
other state (runs, reviews, approvals, ledger) lives in Countersign's own
database, whichever store is used. When Paperclip is used, Countersign's agents are
created there with heartbeats and wakes off, so only Countersign's dispatcher
starts work.

## Consequences

- A fresh install needs only Postgres; Paperclip is a choice, not a dependency.
- Both implementations pass the same conformance suite
  (`tests/controlplane/conformance.ts`).
- Moving between stores means moving open tickets; history stays in Countersign.
