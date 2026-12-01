---
title: '0009: What judges the agents is protected from the agents'
---

# 0009. What judges the agents is protected from the agents

## Status

Accepted.

## Context

Countersign's agents can open pull requests against repositories, including the
platform's own warehouse. A change to a rubric, an eval set or the risk tiers
changes how every future output is judged.

## Decision

Charters, rubrics, eval sets, the model catalog, `tiers.yaml`, the reviewer and
pre-mortem prompts, the warehouse allowlist and `.github/` are protected paths.
The `locked-paths` CI check fails a pull request that changes them unless a
maintainer applies the `owner-change` label. CODEOWNERS requests the
maintainer's review. Agents' own diffs are also refused by the
`protected_paths` L0 check when they touch `.github/`.

## Consequences

- Neither an agent nor a contributor can quietly loosen the standards.
- Changes to protected paths need a sentence of justification and a maintainer.
