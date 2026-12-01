---
title: 'Deploying to a server'
description: 'Run Countersign on one small Linux server with Docker Compose, including secrets, backups to R2, restore tests and upgrades.'
---

# Deploying to a server

Countersign is built to run on one small server: a modest VPS is enough.
Models run at the providers; the server runs only the control layer.

## Install

On Ubuntu 24.04 with Docker Engine and the Compose plugin:

```bash
git clone https://github.com/mhashirhassan22/countersign.git
cd countersign
cp .env.example .env   # fill in the values you need; see the comments in the file
docker compose up -d --build
```

No service port is published outside the Compose network. Reach the CLI with
`docker compose run --rm worker countersign <command>`, and Telegram for
everything else.

| Capability             | Values in `.env`                                                       |
| ---------------------- | ---------------------------------------------------------------------- |
| Required               | `POSTGRES_PASSWORD`, `OPENROUTER_API_KEY`                              |
| Owner notifications    | `TELEGRAM_BOT_TOKEN`, `OWNER_TELEGRAM_CHAT_ID`                         |
| Engineer (GitHub)      | `GITHUB_TOKEN_WORKER`, `GITHUB_TOKEN_PUBLISHER`                        |
| Waitlist and analytics | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` ([guide](waitlist.md)) |
| Backups                | `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| Email                  | `EMAIL_API_KEY` (Resend), `UNSUBSCRIBE_HMAC_KEY`                       |
| Paperclip              | `CONTROL_PLANE_URL`, `CONTROL_PLANE_API_KEY` ([guide](paperclip.md))   |

Each service receives only the variables it needs (see `docker-compose.yml`).

## Coding seats

Log the Codex CLI in once. The login lives in the `codex_home` volume, outside
the agent's worktree:

```bash
docker compose run --rm worker codex login --device-auth
```

See [Coding seats](coding-seats.md) to add others or compare them.

## Backups

With the R2 values set, `backup:nightly` (02:00 UTC) uploads, under
`backups/<date>/`:

- a `pg_dump` of the database,
- the artifacts folder,
- one export per waitlist D1 database.

Backups older than `backup_retention_days` are deleted. On the first of each
month, `backup:restore-test` restores the newest dump into a scratch database,
checks it and drops it. Run both by hand at any time:

```bash
docker compose run --rm scheduler countersign job run backup:nightly
docker compose run --rm scheduler countersign restore-test
```

A failing job sends one `job_failed` notification per job per day.

## Upgrading

```bash
git pull
docker compose up -d --build
```

`migrate` runs before the other services start, so schema changes apply on the
way up. Read [CHANGELOG.md](https://github.com/mhashirhassan22/countersign/blob/main/CHANGELOG.md)
first for anything that needs a manual step.

## Logs

Every service logs JSON lines to stdout. Set `LOG_LEVEL` (`debug`, `info`, `warn`,
`error`) to change the verbosity:

```bash
docker compose logs -f worker publisher
```

Services are written never to log prompt bodies, secrets or email addresses.

## Before you rely on it

Work through the [production checklist](production-checklist.md). It verifies
each capability against the real services you configured.
