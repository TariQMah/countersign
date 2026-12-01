---
title: 'Using Paperclip as the control plane'
description: 'Keep Countersign''s tickets in Paperclip to get its board, org chart and UI, while Countersign keeps the review ladder, publish gate and spend ceilings.'
---

# Using Paperclip as the control plane

By default Countersign stores tickets in its own database. If you already use
[Paperclip](https://github.com/paperclipai/paperclip), or want its board, org
chart and web UI, point Countersign at it instead. Tickets become Paperclip
issues; everything else (runs, reviews, the publish gate, ceilings, the ledger)
stays in Countersign.

Countersign only uses Paperclip as a ticket store. It never lets Paperclip start
an agent process, so Paperclip's heartbeats and adapters are switched off for
Countersign's agents.

## Install Paperclip

Paperclip needs Node.js 24.11 or later and its own Postgres database. It runs
outside Countersign's Compose file. Tested with `paperclipai@2026.1117.0`:

```bash
sudo npm install -g paperclipai@2026.1117.0
DATABASE_URL=postgres://<user>:<password>@<host>:5432/paperclip \
  paperclipai onboard --yes --no-install-service
paperclipai run
```

It listens on port 3100. The Countersign containers must reach it: for example
run it with `--bind lan` behind a host firewall, and allow the hostname with
`paperclipai allowed-hostname <host>` in authenticated mode.

## Connect Countersign

In `.env`:

```bash
CONTROL_PLANE_URL=http://host.docker.internal:3100
# Only in authenticated mode: paperclipai token board create --name countersign
CONTROL_PLANE_API_KEY=
```

Then restart: `docker compose up -d`.

## Create the company and agents

For each business, create a company named after the business slug, and agents
named `engineer`, `growth` and `chief` with heartbeats and wakes off:

```bash
curl -X POST $CP/api/companies -H 'content-type: application/json' -d '{"name":"demo"}'
# for each of engineer, growth, chief:
curl -X POST $CP/api/companies/<companyId>/agents -H 'content-type: application/json' -d '{
  "name": "engineer", "role": "general",
  "adapterType": "process", "adapterConfig": {"command": "false"},
  "runtimeConfig": {"heartbeat": {"enabled": false, "wakeOnDemand": false}}
}'
```

`heartbeat.enabled: false` turns off timer wakes, and `wakeOnDemand: false` turns
off wakes on assignment and comments. The `process` adapter with the command
`false` makes sure even an unexpected wake starts nothing.

## What Countersign uses

| Operation             | Endpoint                                                                 |
| --------------------- | ------------------------------------------------------------------------ |
| Create a ticket       | `POST /api/companies/:companyId/issues`                                  |
| Read a ticket         | `GET /api/issues/:id`                                                    |
| An agent's open tickets | `GET /api/companies/:companyId/issues?assigneeAgentId=…&status=…`      |
| Add a comment         | `POST /api/issues/:id/comments` (body prefixed with `[<author>]`)        |
| Read comments         | `GET /api/issues/:id/comments`                                           |
| Mirror the status     | `PATCH /api/issues/:id`                                                  |

Status mapping: `open` → `todo`, `in_progress` → `in_progress`, `in_review` →
`in_review`, `awaiting_owner` → `blocked`, `done` → `done`, `cancelled` →
`cancelled`. A comment you write in Paperclip's UI has no prefix and is read as
the owner's.

Verify the connection with the conformance suite:

```bash
LIVE=1 CONTROL_PLANE_URL=<url> CONTROL_PLANE_API_KEY=<key> \
  pnpm vitest run tests/controlplane/paperclip.live.test.ts
```

See [Countersign and Paperclip](../comparison.md) for how the two projects divide
the work.
