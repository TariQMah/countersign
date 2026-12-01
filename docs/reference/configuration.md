---
title: 'Configuration reference'
description: 'Every Countersign config file — platform settings, model catalog, risk tiers, seats, agents and per-business overlays — and what each controls.'
---

# Configuration reference

All behaviour that is a policy rather than an algorithm lives in `config/`, as
YAML and Markdown. Every service runs `countersign config check` at start and
refuses to run with an invalid file, naming the file and key.

```text
config/
  platform.yaml            # platform-wide limits: dispatch, fan-out, warehouse, email
  models.catalog.yaml      # every model: vendor, provider pin, prices, data rules; reviewer roles   (protected)
  tiers.yaml               # risk tiers and trust defaults                                          (protected)
  seats.yaml               # coding-agent CLIs the Engineer can run
  audit.yaml               # auditor, optimizer, shadow and scorecard settings
  injection_stoplist.txt   # words that get a phrase quoted from Reddit dropped before reuse in prompts
  prompts/                 # workflow and reviewer prompt templates ({{name}} variables)
  agents/<agent>/
    charter.md             # who the agent is and what it must never do                        (protected)
    models.yaml            # its ticket types: kind, visibility, data class, checks, escalation
    tools.yaml             # the model and knowledge files behind its `ask` tool
    rubrics/               # what reviewers judge its output against                           (protected)
    playbooks/             # how-to notes per ticket type, added to the context
    evals/                 # planted and pushback test sets                                    (protected)
  businesses/<slug>/
    business.yaml          # name, timezone, product, landing URL, allowed domains, caps
    repos.yaml             # repositories the Engineer may change, and their commands
    reddit.yaml            # subreddits, their rules, fit threshold, drafts per day
    ads.yaml               # ad account, targeting and variant rules
    segments.yaml          # email segments and sender
    handbook.md, facts.md  # what agents should know about the business
    banned_claims.txt      # phrases no output may contain
    waitlist.md            # the waitlist page content
    agents/<agent>/        # per-business overrides of any agent file, plus notes.md
```

Files marked **(protected)** change what agents may do or how their work is
judged. The `locked-paths` CI check fails a pull request that touches them until
a maintainer applies the `owner-change` label.

## Ticket types

Each entry in an agent's `models.yaml`:

| Key                         | Meaning                                                                          |
| --------------------------- | -------------------------------------------------------------------------------- |
| `kind`                      | `workflow` (coded steps) or `seat_loop` (coding seat in a worktree)              |
| `visibility`                | `internal`, `customer` or `public`; visible output needs L1 and is at least tier 1 |
| `action_types`              | What the type may ask the publisher to do (`merge`, `email_send`, …)             |
| `data_class`                | `none`, `reddit` or `personal`; restricts which models may see it                |
| `checks`, `check_params`    | The L0 checks and their parameters                                               |
| `calls.<name>.escalation`   | For workflows: the model and effort list, cheapest first                         |
| `escalation`                | For seat loops: the seat and effort list                                         |
| `max_steps`, `max_tokens`   | Run ceilings                                                                     |
| `on_fail`                   | `cancel` instead of escalating to the owner when the list runs out              |
| `human_posts`               | The owner posts the result by hand (L4 instead of L3)                            |
| `sensitive`, `deferrable`, `off_peak_only` | Larger review samples; may wait for the audit cap; runs only off-peak |

## platform.yaml

| Key                                         | Default | Meaning                                                    |
| ------------------------------------------- | ------- | ---------------------------------------------------------- |
| `dispatch_interval_seconds`                 | 60      | How often the dispatcher looks for eligible tickets        |
| `max_concurrent_runs`                       | 2       | Runs at once across all agents                             |
| `max_revisions`                             | 1       | Reviewer-feedback rewrites before escalating               |
| `max_requeues`, `requeue_delay_minutes`     | 6, 30   | Retries of a run that hit a transient failure              |
| `recover_stale_minutes`, `max_recoveries`   | 30, 2   | Resuming runs whose worker died                            |
| `check_timeout_seconds`                     | 900     | Timeout for test and lint commands                         |
| `approval_expiry_days`                      | 7       | Pending approvals expire after this                        |
| `backup_retention_days`                     | 30      | Days of nightly backups kept in R2                         |
| `notes_max_lines`                           | 40      | Maximum length of an agent's `notes.md`                    |
| `fanout.*`                                  |         | Pilot size, concurrency, sample sizes, rerun and failure limits |
| `warehouse.*`                               |         | Search limits, call limits, quarantine and promotion rules |
| `email.*`                                   |         | Owner-approval threshold, send rate, failure limit         |

## tiers.yaml

| Key                       | Meaning                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| `always_owner`            | Action types that are always tier 2                                              |
| `tier1_actions`           | Action types that are at least tier 1                                            |
| `tier0_max_musd`          | Above this cost an action is at least tier 1                                     |
| `start_act_then_report`   | Action types that start in `act_then_report` instead of `ask_first`              |
| `clean_approvals_to_earn` | Approvals in a row with no incident before an action type moves to `act_then_report` |

## Environment variables

Secrets and host-specific values live in `.env`, never in `config/`. See
[`.env.example`](https://github.com/mhashirhassan22/countersign/blob/main/.env.example)
for the full list, grouped by the capability each one switches on.
