# Contributing to Countersign

Thanks for taking the time to help. This guide covers setting up a development
environment, the checks a pull request must pass, and the few rules that are
specific to this project.

## Ground rules

- Be kind. Read the [Code of Conduct](CODE_OF_CONDUCT.md).
- For anything larger than a small fix, open an issue first so we can agree on
  the approach before you spend time on it.
- Report security problems privately. See [SECURITY.md](SECURITY.md).

## Development setup

You need:

- Node.js 22.12 or later (`.nvmrc` pins the major version)
- pnpm 9, through Corepack: `corepack enable`
- PostgreSQL 16 for the test suite

```bash
git clone https://github.com/mhashirhassan22/countersign.git
cd countersign
corepack enable
pnpm install

# A throwaway Postgres for tests. Each test creates and drops its own database.
docker run -d --name countersign-pg -p 5432:5432 \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=platform postgres:16
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/platform

pnpm test
```

To see the whole system working end to end without any API keys, run
`pnpm countersign demo` (see the [README](README.md#try-it-in-two-minutes)).

## Checks

Every pull request runs the same checks as CI. Run them before you push:

| Command          | What it checks                                         |
| ---------------- | ------------------------------------------------------ |
| `pnpm lint`      | ESLint and Prettier (`pnpm format` fixes formatting)   |
| `pnpm typecheck` | TypeScript, with no emit                               |
| `pnpm test`      | Vitest; needs `DATABASE_URL`                           |
| `pnpm build`     | Compiles `src/` and the warehouse utilities to `dist/` |

Tests never call a real model or a real outside service. They use the fakes in
`src/testing/`. Tests that need real services are named `*.live.test.ts` and
skip themselves unless `LIVE=1` is set.

## Documentation

The docs in `docs/` are also the website, built with VitePress. It has its own
`package.json`, so its dependencies stay out of the main project:

```bash
pnpm --dir docs install
pnpm --dir docs dev     # http://localhost:5173/countersign/
```

## Project layout

| Path                 | Contents                                                       |
| -------------------- | -------------------------------------------------------------- |
| `src/cli/`           | The `countersign` command line                                 |
| `src/llmproxy/`      | The model gateway: routing, ceilings, cost ledger              |
| `src/review/`        | The review ladder (L0 checks to L4 owner review)               |
| `src/publisher/`     | The publish gate and the handlers that merge, send and spend   |
| `src/harness/`       | Agent runs: context, steps, coding seats, escalation           |
| `src/workflows/`     | Coded workflows (Reddit drafts, ad variants, bulk email)       |
| `src/scheduler/`     | Scheduled jobs                                                 |
| `src/controlplane/`  | Ticket storage: built-in Postgres or Paperclip                 |
| `config/`            | Agents, prompts, rubrics, model catalog, per-business settings |
| `db/migrations/`     | SQL migrations, applied in order                               |
| `warehouse/`         | Reusable, tested utilities that agents call instead of rewriting |
| `docs/`              | Documentation, also published as the project website           |

[docs/architecture.md](docs/architecture.md) explains how the pieces fit.

## Pull requests

- Keep each pull request to one change. Small pull requests are reviewed faster.
- Add or update tests for any behaviour you change.
- Document new commands in [docs/reference/cli.md](docs/reference/cli.md) and new
  configuration in the relevant guide.
- Write commit messages in the imperative ("Add Slack notifier", not "Added").
- Do not commit secrets. Every secret is an environment variable listed in
  `.env.example` with an empty value.
- Add no runtime dependency without discussing it in an issue first.

### Protected paths

Some files decide what agents are allowed to do or how their work is judged:
agent charters, review rubrics, evaluation sets, the model catalog, risk tiers,
the reviewer prompts, the warehouse dependency allowlist and `.github/`. The
`locked-paths` CI check fails a pull request that changes them until a
maintainer applies the `owner-change` label after reviewing the change. This is
the same rule the platform applies to its own agents, so please explain the
reason for any such change in the pull request description.

### Warehouse utilities

A new utility in `warehouse/utilities/<name>/` needs a `card.yaml`, a `run.ts`
and a test in `tests/warehouse/<name>.test.ts`. The `warehouse-gate` check
verifies the card, runs the test, and rejects imports outside Node.js built-ins
and `warehouse/allowlist.lock`. Run `pnpm countersign warehouse index` and
commit the updated `warehouse/index.json`.

## Releasing

Maintainers tag releases as `vX.Y.Z` and record changes in
[CHANGELOG.md](CHANGELOG.md).
