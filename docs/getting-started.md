---
title: 'Getting started'
description: 'Run the Countersign demo in two minutes with no API keys, then start a real instance with Docker Compose and two settings.'
---

# Getting started

## 1. See it work (two minutes, no keys)

You need Docker with the Compose plugin.

```bash
git clone https://github.com/mhashirhassan22/countersign.git
cd countersign
docker compose -f docker-compose.demo.yml run --rm demo
```

The demo runs the real workflows, review ladder, publish gate and cost ledger on
a throwaway database. Only the model provider and GitHub are simulated. You will
see:

- a model call escalating after a bad answer,
- a Reddit draft rejected by a deterministic check, then by a reviewer from
  another vendor, then rewritten and passed,
- a merge refused for missing reviews, then executed once they pass,
- a database migration held for your approval,
- a model call refused by a spend ceiling.

Without Docker, use Node.js 22 and any Postgres 16:

```bash
corepack enable && pnpm install
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm countersign demo
```

## 2. Run a real instance

### Start the stack

```bash
cp .env.example .env
```

Set the two required values in `.env`:

```bash
POSTGRES_PASSWORD=<any long random string>
OPENROUTER_API_KEY=<from https://openrouter.ai/keys>
```

```bash
docker compose up -d
```

`migrate` applies the schema and exits. `worker`, `llm-proxy`, `publisher`,
`scheduler` and `notifier` stay up. In production, run commands with
`docker compose run --rm worker countersign <command>`. The examples below
shorten that to `countersign <command>`. Adding an alias helps:

```bash
alias countersign='docker compose run --rm worker countersign'
```

### Create a business

Each business is a folder in `config/businesses/`. The repository ships `demo`:
edit `config/businesses/demo/business.yaml` (name, timezone, product one-liner,
landing URL, allowed domains), then:

```bash
countersign config check
countersign business create --slug demo
countersign ceiling set --business demo --all-levels --usd 20
```

Every ceiling starts at $0, so nothing spends until you set one. `--all-levels`
gives the business and each team and agent the same monthly ceiling; set them
individually later.

### Give an agent some work

The Growth agent's Reddit desk needs no other accounts. Put a subreddit you
follow and its rules in `config/businesses/demo/reddit.yaml`, then paste a thread
you found:

```bash
countersign reddit add --business demo \
  --url https://www.reddit.com/r/SaaS/comments/abc123/how_do_you_price/ \
  --file thread.txt
```

Within 30 minutes `reddit:scan` scores it. Good threads get a draft, and the
daily digest arrives at `digest_time`. Follow along with:

```bash
countersign ticket list --business demo --all
countersign ticket show <id>
countersign inbox --business demo
countersign report cost --business demo --month 2026-12
```

When you post a draft yourself, record it with `countersign reddit posted <id>`.

### Optional: Telegram

Create a bot with @BotFather and put `TELEGRAM_BOT_TOKEN` and your chat ID
(`OWNER_TELEGRAM_CHAT_ID`) in `.env`. Digests, approvals, objections and
escalations then arrive in Telegram. You answer with `/approve`, `/deny`,
`/posted`, `/thread`, `/do`, `/ceiling` and the other commands in the
[CLI reference](reference/cli.md). Only your chat ID is answered.

### Optional: the Engineer

The Engineer ships pull requests to your repositories through a coding seat.

1. Point `product` in `config/businesses/demo/repos.yaml` at your repository
   (HTTPS URL, install, test and lint commands).
2. Create two fine-grained GitHub tokens for that repository:
   `GITHUB_TOKEN_WORKER` (contents and pull requests: read and write, used to
   push branches and open PRs) and `GITHUB_TOKEN_PUBLISHER` (the same, used only
   by the publisher to merge).
3. Log the Codex CLI in once. The login is kept in a volume:

   ```bash
   docker compose run --rm worker codex login --device-auth
   ```

4. Give the Engineer a ticket:

   ```bash
   countersign ticket create --business demo --agent engineer --type pull_request \
     --repo product --title "Add HELLO.md" --dod "HELLO.md exists and contains the word hello"
   ```

The PR is opened, tested, reviewed by two models from other vendors, and merged
by the publisher. Merges of migrations wait for your approval.

## Next steps

- [Architecture](architecture.md): how the services fit together
- [Deploying to a server](guides/deploy.md): backups, updates and the production checklist
- [Adding a business](guides/new-business.md)
- [Using Paperclip as the control plane](guides/paperclip.md)
- [Configuration reference](reference/configuration.md)
