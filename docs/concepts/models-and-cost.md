---
title: 'Models and cost'
description: 'Cheapest-model-first escalation, cross-vendor routing through OpenRouter, data-class rules and per-business, per-team and per-agent spend ceilings enforced before every LLM call.'
---

# Models and cost

No agent talks to a model provider directly. Every call goes through
`llm-proxy`, which is the only service holding `OPENROUTER_API_KEY`. That one
rule is what makes models swappable, spend cappable and every call auditable.

## Cheapest model first

Each model call in a workflow has an **escalation list** in the agent's
`models.yaml`:

```yaml
reddit_draft:
  calls:
    draft:
      escalation:
        - { model: haiku-5.5, effort: low }
        - { model: haiku-5.5, effort: medium }
        - { model: gpt-6.1-terra, effort: medium }
```

A call starts at the first step. It moves up only when the answer:

- does not match the call's JSON schema,
- fails the ticket type's L0 checks, or
- fails a workflow's own validation.

When the list runs out, the run escalates to you (or cancels, for ticket types
with `on_fail: cancel`). Every attempt, including the rejected ones, is in the
ledger. Coding work escalates the same way across **seats** (coding-agent CLIs) and
their effort levels, as listed for the `pull_request` ticket type.

## The model catalog

`config/models.catalog.yaml` lists every model the platform may use:

```yaml
haiku-5.5:
  vendor: anthropic
  openrouter_model: anthropic/claude-haiku-5.5
  provider_pin: anthropic # one provider, fallbacks off
  in: 100000 # micro-dollars per million input tokens
  cached: 10000
  out: 500000
  trains_on_inputs: false
  china_hosted: false
```

- **Prices are config.** Cost is computed from the catalog and the token usage the
  provider reports, including cached tokens, reasoning tokens, long-prompt price
  tiers and peak-hour multipliers.
- **Providers are pinned.** Each model routes to one provider with fallbacks off,
  so the data-class guarantees below hold.
- **Money is integer micro-dollars** everywhere (one dollar is 1,000,000), so
  ceilings and budgets never suffer floating-point drift.
- **Effort is normalised.** `none`, `minimal`, `low`, `medium`, `high` and `max` map
  to each provider's reasoning settings.

`countersign config check` refuses an escalation list that names a model not in
the catalog, or a model not allowed for the ticket type's data class.

## Data classes

Each ticket type declares the data it handles:

| `data_class` | Example                       | Allowed models                                        |
| ------------ | ----------------------------- | ----------------------------------------------------- |
| `none`       | Code, ad copy                 | Any model in the catalog                              |
| `reddit`     | Thread text from Reddit users | Models that do not train on inputs and are not China-hosted |
| `personal`   | Waitlist emails, names        | The same                                              |

The rule is checked at config load and again by the proxy on every request.

## Spend ceilings

Every business, team and agent has a **monthly ceiling**. Before each call, the
proxy compares month-to-date spend at all three levels with their ceilings:

- At 80% of a ceiling you get a warning notification.
- At 100%, the call is refused with `ceiling_reached` and that level is paused.
  Other agents keep working inside their own ceilings.
- `countersign resume` unpauses a level. If its spend is still at the ceiling, the next call pauses it again, so raise the ceiling first:

```bash
countersign ceiling set --business demo --agent growth --usd 15
countersign resume --business demo --agent growth
```

New businesses start with every ceiling at **$0**, so nothing spends until you
set a budget. The quickest start is one ceiling for every level:

```bash
countersign ceiling set --business demo --all-levels --usd 20
```

Runs also have per-ticket-type limits (`max_steps`, `max_tokens`). A run that
reaches one stops as `ceiling_hit` and escalates to you.

Audit and tuning work (weekly audits, replays, prompt optimisation, shadow runs)
has its own monthly cap, `audit_tuning_monthly_cap_musd`. When it is reached,
those jobs are deferred to the first of the next month instead of pausing
anything.

## Where the money went

```bash
countersign report cost --ticket <id>          # per model and purpose, plus seat runs
countersign report cost --business demo --month 2026-12
countersign ceiling show --business demo       # ceilings, spend and paused flags
countersign pnl --business demo --week 2026-W49  # revenue, costs, cost per signup
```

Coding seats on a flat subscription (such as a Codex or Claude Code plan) record their
token usage and wall time from their logs in `seat_usage`. Their subscription
fees go into the ledger with `countersign ledger add`.
