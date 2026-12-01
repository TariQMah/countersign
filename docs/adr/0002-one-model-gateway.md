---
title: '0002: Every model call goes through one gateway'
---

# 0002. Every model call goes through one gateway

## Status

Accepted.

## Context

Agents that hold provider keys can call any model, at any price, with any data.
Spend can then only be reconciled after the fact, and swapping a model means
changing every agent.

## Decision

Only `llm-proxy` holds a provider key (OpenRouter). Every call names the
business, actor, purpose, ticket type, model, effort and data class. Before the
call, the proxy validates the request against the model catalog and the
data-class rules and checks three levels of monthly ceiling. After it, the
proxy records tokens and cost.

## Consequences

- Models are swapped by editing YAML, and every dollar is attributed.
- A ceiling stops spend before the call that would cross it.
- Coding seats are the exception: they talk to their vendor directly. Their
  usage is collected from their logs into the same ledger, and their sign-in
  files are kept outside the agent's worktree.
