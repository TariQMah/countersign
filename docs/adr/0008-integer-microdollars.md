---
title: '0008: Money is integer micro-dollars'
---

# 0008. Money is integer micro-dollars

## Status

Accepted.

## Context

Ceilings, budgets and ledgers compare and sum many small amounts. Floating-point
dollars drift, and a budget check that is off by a rounding error is a bug.

## Decision

Every amount is stored and computed as an integer number of micro-dollars
(one dollar is 1,000,000) in `bigint` columns, parsed as JavaScript numbers.
Prices in the model catalog are micro-dollars per million tokens. The CLI
accepts dollars and converts them exactly (`usdToMusd`).

## Consequences

- Sums and comparisons are exact.
- Display code divides by 1,000,000; nothing else does arithmetic in dollars.
