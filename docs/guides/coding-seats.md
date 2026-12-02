---
title: 'Coding seats'
description: 'Configure the coding-agent CLIs the Engineer uses (Codex CLI, Claude Code, others) and compare them with a bake-off.'
---

# Coding seats

A **seat** is a coding-agent CLI the Engineer runs inside a git worktree. Seats
are defined in `config/seats.yaml`, and the `pull_request` ticket type lists them
in escalation order in `config/agents/engineer/models.yaml`.

```yaml
codex:
  vendor: openai
  command: [codex, exec, --json, --sandbox, workspace-write, -C, '{worktree}', '-']
  prompt_via: stdin
  efforts: [low, medium, high]
  cap_patterns: ['usage limit', 'rate limit'] # output that means "seat capped, move on"
  timeout_seconds: 3600
  mcp_args: [...] # how the seat reaches the run's warehouse and fan-out tools
```

The harness replaces `{worktree}` and `{effort}`, writes the prompt on stdin, and
runs the seat with a restricted environment and no network. It then installs,
tests and lints the result itself; the seat's own claims are not trusted. Steps
naming a seat that is not defined are skipped, so adding a seat is a config
change.

### Claude Code

The `claude` seat runs Claude Code in print mode on the Sonnet model, the balanced default. Effort maps straight onto the CLI: the harness substitutes the escalation step's effort into `--effort {effort}`, and the seat declares `efforts: [low, medium, high]`. The prompt is piped to stdin by the runner (print mode reads it, so the command has no trailing `-`: the CLI would treat it as another file for `--mcp-config`), and `--verbose` is required with `-p --output-format stream-json`. `--output-format stream-json` gives the harness the `usage` records it reads for token counts. `--permission-mode acceptEdits` lets the seat edit files without a prompt in a non-interactive run.

Tool access comes from `--mcp-config`, which takes a JSON string as well as a file: the seat wires the same `countersign mcp-stdio` server as the codex seat, with `{tool_url}` and `{tool_token}` replaced by the harness. `--strict-mcp-config` keeps the seat on that server only. Without it, a `-p` run also connects the MCP servers in the worktree's `.mcp.json`, even in a folder never trusted.

The CLI is installed at a pinned version in the `Dockerfile` (`ARG CLAUDE_CODE_VERSION`). `--setting-sources user` loads only the operator's user settings, so project (`.claude/settings.json`) and local (`.claude/settings.local.json`) hooks in the worktree never run; the subscription login is unaffected, because it lives in the config directory, not in a setting source.

Sign-in: the worker's Claude login lives in the worker-only `claude_home` volume, mounted at `/claude` with `CLAUDE_CONFIG_DIR=/claude` set on the worker (see `docker-compose.yml`); the runner passes that variable through to the seat process. Sign in once from the host with `docker compose exec worker claude auth login`, then check it with `docker compose exec worker claude auth status`. The login survives a worker restart: `docker compose restart worker`, then run `claude auth status` again and confirm it still reports the subscription account. A login stored only in the container layer would be lost on recreation; only the volume persists it.

To check that a worktree hook stays inactive, copy `tests/fixtures/seats/worktree` to a scratch directory, run a bake-off against it, and confirm no `.hook-ran` file appears in the worktree while the run still reaches the Countersign MCP server. The fixture's hook would create that file if project settings were loaded.

## Bake-off

Compares coding seats on the Engineer's `pull_request` work by running the same
five tickets with the escalation list reordered. Seats are flat-rate, so the
comparison is first-pass rate, attempts and wall time, not token cost.

## Before you start

- Pick five recent tickets of the `product` repository that have tests, cover
  different kinds of change (a bug fix, a small feature, a refactor, a test-only
  change, a config change) and were finished by the current lead seat.
- Every seat to compare must be in `config/seats.yaml` (for example `codex` and
  a `coding-plan` seat) and logged in on the worker.
- Pause the Engineer so the dispatcher does not pick the tickets up mid-change:

```bash
docker compose run --rm worker countersign pause --business demo --agent engineer
```

## For each seat

1. In a branch of the platform repository, put the seat under test first in the
   `pull_request` escalation list of `config/agents/engineer/models.yaml`, keeping
   the other steps after it. Deploy that config to the server only (do not merge it).
2. For each of the five tickets, create a copy with the same title and definition
   of done, for example:

```bash
docker compose run --rm worker countersign ticket create --business demo --agent engineer --type pull_request --repo product --title "<title> (bake-off <seat>)" --dod "<definition of done>"
```

3. Resume the Engineer and let the dispatcher run the five tickets:

```bash
docker compose run --rm worker countersign resume --business demo --agent engineer
```

4. When all five are `in_review`, `done` or `awaiting_owner`, record for each ticket:

```bash
docker compose run --rm worker countersign report cost --ticket <ticket_id>
```

   and from the database the final `attempt_index`, `revision_count` and status of its run:

```bash
docker compose exec postgres psql -U platform -d platform -c "select ticket_id, status, attempt_index, revision_count, step_count from platform.runs where ticket_id = '<ticket_id>'"
```

5. Close the bake-off pull requests without merging, and cancel the tickets:

```bash
docker compose run --rm worker countersign ticket cancel <ticket_id>
```

## Report

Write `docs/bakeoffs/<YYYY-MM-DD>-pull_request-seats.md` with one row per seat:
tickets passing at `attempt_index` 0, mean attempts, tickets escalated, mean
wall seconds (from `seat_runs`), and any seat-capped runs. Restore the original
escalation list on the server afterward. Changing the committed escalation list
is a normal pull request reviewed by the owner.
