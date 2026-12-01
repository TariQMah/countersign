---
title: 'Agents, tickets and runs'
description: 'The three AI agents (Chief of Staff, Engineer, Growth), how tickets carry work to them, and how coded workflows and coding seats execute it.'
---

# Agents, tickets and runs

## Businesses, teams and agents

One Countersign instance runs any number of **businesses**, each with its own
config folder, ceilings, ledger and tickets. A business has three teams and
three agents:

| Agent         | Team     | Does                                                                                   | Never                    |
| ------------- | -------- | -------------------------------------------------------------------------------------- | ------------------------ |
| `chief`       | `core`   | Plans the week from measured results, checks in daily, pushes back on owner instructions that contradict the evidence, steps in on stuck tickets | Spends, publishes or approves |
| `engineer`    | `build`  | Ships pull requests to your product repositories through a coding seat                 | Merges its own work      |
| `growth`      | `market` | Scores Reddit threads, drafts replies, writes ad variants and bulk emails              | Posts on Reddit          |

Teams can be paused or capped as a unit: pausing `market` stops all marketing
spend while the Engineer keeps shipping.

An agent is a folder, not code: `config/agents/<agent>/` holds its `charter.md`,
`models.yaml` (ticket types and escalation lists), `rubrics/`, `playbooks/`,
`evals/` and `tools.yaml`. A business can override any of these files in
`config/businesses/<slug>/agents/<agent>/`, and keeps the agent's `notes.md`
there.

## Tickets

A ticket is a title, an assigned agent, and a body that starts with a
front-matter block:

```text
---
type: pull_request
repo: product
goal: business
dod: HELLO.md exists and contains the word hello
---
Optional free text for the agent.
```

`type` selects the ticket type in the agent's `models.yaml`, which sets its kind,
visibility, data class, checks, limits and escalation list. Create one with:

```bash
countersign ticket create --business demo --agent engineer --type pull_request \
  --repo product --title "Add HELLO.md" --dod "HELLO.md exists and contains the word hello"
```

Statuses: `open`, `in_progress`, `in_review`, `awaiting_owner`, `done`,
`cancelled`. You can comment on any ticket (`countersign ticket comment`); the
agent reads comments on its next run, and an unread comment blocks its next
publish.

### Where tickets live

Countersign talks to tickets through a six-method port
(`src/controlplane/port.ts`). Two implementations ship:

- **Built-in** (default): tables in the platform database. Use `countersign ticket
  list | show | comment` and `countersign inbox`.
- **[Paperclip](../guides/paperclip.md)**: set `CONTROL_PLANE_URL`, and tickets are
  Paperclip issues, so you get its board, org chart and UI.

## Runs

The dispatcher starts at most one run per agent at a time, for the agent's
oldest eligible ticket. A run:

1. checks the ticket's front matter and records its tier,
2. builds the agent's context in a fixed order: charter, facts, measured
   assumptions, notes, playbook, ticket, last 20 comments,
3. executes the ticket type,
4. records steps, tokens and cost, and stops at the type's `max_steps` or `max_tokens`,
5. sets the ticket status, or escalates to you with a reason.

Runs are checkpointed, so a crashed worker resumes where it stopped
(`runs:recover`). Repeated failures escalate instead of looping.

### Workflows and seats

Ticket types come in two kinds:

- **`workflow`**: coded steps with one model call each (`ctx.call`), each with
  its own schema, checks and escalation list. Reddit scoring and drafting, ad
  variants, bulk email and the Chief of Staff's daily check-in are workflows.
  They are cheap, deterministic in shape, and replayable on eval sets.
- **`seat_loop`**: a coding-agent CLI works inside a git worktree of the target
  repository, with no network in its sandbox. The Codex CLI ships configured in
  `config/seats.yaml`; any CLI that takes a prompt on stdin and edits a directory
  (Claude Code, Gemini CLI, Aider) can be added as another seat, and steps that
  name a seat you have not defined are skipped. The harness then runs the repository's tests and lint, opens the pull
  request, runs L1 and L3, and asks the publisher to merge.

Seats get tools over MCP for the run: `find_utility` and `call_utility` from the
[warehouse](warehouse.md), `ask` (a question to another agent's knowledge),
`propose` (suggest work for another agent) and `spawn_batch` (hand bulk work to
[fan-out](workflows.md#fan-out) workers).

## Owner instructions and pushback

```bash
countersign do --business demo "Cut the price to $9 to get more signups"
```

The Chief of Staff classifies the instruction and computes its tier. For tier 1
and 2 instructions it builds an evidence bundle from measured assumptions,
experiments and the ledger, writes a pre-mortem, and may **object once** with
evidence:

```text
OBJECTION 1a2b3c4d: the $19 → $12 experiment in week 46 lowered revenue per signup
by 38% with no change in signups (experiment 7f3e…).
```

You answer `/proceed`, `/change <new instruction>` or `/drop`. Either way the
decision and, later, its outcome are recorded, and `countersign scoreboard` shows
who turned out to be right.
