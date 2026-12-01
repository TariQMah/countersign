---
title: 'Countersign and Paperclip'
description: 'How Countersign compares with Paperclip for running AI agent teams. Paperclip orchestrates agents; Countersign gates and caps what they ship, and the two run together.'
---

# Countersign and Paperclip

[Paperclip](https://github.com/paperclipai/paperclip) is the most popular
open-source app for running a company of AI agents: org charts, tickets,
heartbeats, budgets, governance and a polished UI. Countersign can use Paperclip
as its ticket store, so this page is less about choosing one and more about what
each one is for.

**In one line:** Paperclip decides _who works on what_. Countersign decides
_whether the result may leave the building, and what it may cost_.

## Side by side

This comparison is based on Paperclip's public README and website as of
November 2026. If something has changed,
[open an issue](https://github.com/mhashirhassan22/countersign/issues) and we will
correct it.

|                            | Paperclip                                                                   | Countersign                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Focus**                  | Orchestrating a team of agents: org chart, goals, tickets, heartbeats        | Gating and capping what agents do: reviews, credentials, spend                                                   |
| **Agents**                 | Bring your own: Claude Code, Codex, CLI agents, HTTP bots, woken on a heartbeat | Coded workflows with one model call per step, plus coding-agent CLIs for code changes                           |
| **Review before acting**   | Configured task reviews and approval stages govern completion               | Review records required per action: deterministic checks, cross-vendor model reviewers, sampled batch review, human sign-off, recorded against the artifact's hash |
| **Who can merge, send, spend** | Not described in its docs                                               | Only the publisher process holds those credentials, and it refuses actions without passing review records       |
| **Risk handling**          | Approvals for hires and strategic decisions; pause, reassign, stop          | Risk tiers computed in code; tier 2 always asks you; trust per action type is earned after 30 clean approvals and reset by any incident |
| **Spend control**          | Company, agent and project budgets on recorded spend; warning at 80%, auto-pause at 100% | Business, team and agent ceilings checked by the model gateway **before** every call; run step and token limits; a separate cap for audit work |
| **Model use**              | Choose model and harness per agent                                          | Per-call escalation lists, cheapest first; every call through one gateway; providers pinned; data-class rules keep user data away from models that train on it |
| **Bulk work**              | Not described in its docs                                                   | Fan-out to cheap single-shot workers with a pilot and a sampled review                                          |
| **Keeping quality up**     | Activity log and feedback on artifacts                                      | Weekly audits, planted bugs for the reviewers, eval sets, model replay, shadow runs, prompt trials              |
| **Interface**              | Web UI, mobile-friendly, chat connectors                                    | CLI and Telegram, or Paperclip's UI when used together                                                          |
| **Footprint**              | Node.js 24, its own Postgres (embedded for development)                     | Docker Compose with Postgres; starts with two settings                                                           |
| **Licence**                | MIT                                                                         | MIT                                                                                                             |

## Where Countersign goes further

- **The agent cannot act around the review.** In Countersign the credentials to
  merge, send, deploy or spend sit in one process that checks review records for
  the exact artifact hash first. A prompt-injected or confused agent cannot reach
  GitHub's merge button or the email API, because it has no key for them.
- **Spend is stopped before the call, not reconciled after it.** Every model call
  passes through one gateway that checks three levels of ceiling first, so a
  runaway loop stops at the ceiling, give or take the calls already in flight.
- **Reviewers from another vendor.** The model that reviews a draft never comes
  from the vendor that wrote it, and it never sees which model that was. Planted
  bugs test the reviewers every week, and they freeze merges themselves when
  they start missing things.
- **Cheapest model first, measured.** Each call starts on the cheapest model that
  could do it and moves up only on a failed schema or check. Replay and shadow
  runs show when a cheaper model would have done as well.
- **Some channels are human-only by design.** Reddit replies are drafted, never
  posted. Your decision on each draft is recorded as a review.

## Where Paperclip is the better choice

- You want a **web UI** for your agent company, with an org chart, goal tree and
  ticket board you can browse from a phone.
- You want to run **any agent runtime** on a heartbeat (OpenClaw, Claude Code,
  Cursor, HTTP bots) with little configuration.
- You need multi-organisation features, plugins, skills management or
  ready-made team templates.

## Using both

Set `CONTROL_PLANE_URL` and Countersign keeps its tickets in Paperclip: you get
Paperclip's board and UI, and Countersign's reviews, gate and ceilings decide
what ships. Countersign switches off Paperclip's heartbeats for its own agents,
so each run is started once, by Countersign's dispatcher. See
[Using Paperclip as the control plane](guides/paperclip.md).
