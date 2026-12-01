---
title: 'The review ladder'
description: 'L0 deterministic checks, cross-vendor model reviewers, sampled batch review and human sign-off. How Countersign decides which reviews an AI agent''s output needs.'
---

# The review ladder

Every output an agent produces is saved as an **artifact** (a diff, a draft reply,
an email, an ad) with a SHA-256 hash. Reviews are recorded against that hash. If
the artifact changes, its old reviews no longer count.

There are five levels. Which ones are required depends on where the output goes
and how risky the action is.

| Level  | Reviewer                                    | What it catches                                                       |
| ------ | ------------------------------------------- | --------------------------------------------------------------------- |
| **L0** | Deterministic checks (code)                 | Failing tests or lint, secrets, personal data, banned claims, links in subreddits that ban them, missing unsubscribe links, protected paths |
| **L1** | A model from a **different vendor** than the author | Does it meet the definition of done and the rubric? Is it actually helpful? |
| **L2** | A sampled review of a batch                 | Bulk work done by cheap workers: a pilot, then a sample of the batch  |
| **L3** | A stronger model, again cross-vendor        | Risky work: names three ways it could fail and judges their likelihood |
| **L4** | You                                         | Irreversible actions and anything a human posts                        |

## Which levels are required

Computed by code from the ticket type and the action's tier
(`src/review/required.ts`):

- **L0** always.
- **L1** when the output is visible to customers or the public, and for every coding-seat change.
- **L2** when the artifact was produced by [fan-out](workflows.md#fan-out) workers.
- **L3** for tier 1 and tier 2 actions, unless a human posts the result.
- **L4** for tier 2 actions and for channels where you post by hand (Reddit replies).

[Tiers](publish-gate.md#risk-tiers) are also computed by code, never chosen by a
model.

## L0 checks

Checks are small functions in `src/review/checks/`, each registered by name and
listed per ticket type in the agent's `models.yaml`:

```yaml
reddit_draft:
  checks: [sub_rules, link_policy, length, banned_claims]
  check_params: { min_chars: 200, max_chars: 1200, max_links: 1 }
```

| Check             | Fails when                                                                |
| ----------------- | ------------------------------------------------------------------------- |
| `tests`, `lint`   | The repository's test or lint command fails in the agent's worktree        |
| `protected_paths` | A diff touches `.github/**` or a path outside the repo's `allowed_paths`  |
| `secret_scan`     | A diff adds something that looks like a key or token                      |
| `pii_scan`        | Output contains an email address or phone number outside allowed globs    |
| `sub_rules`       | A Reddit draft breaks the subreddit's link or product-mention rules       |
| `link_policy`     | Links point outside `allowed_domains`, or there are too many             |
| `length`          | Output is shorter or longer than the ticket type allows                   |
| `banned_claims`   | Output contains a line of the business's `banned_claims.txt`              |
| `merge_fields`, `unsubscribe` | An email has unfilled fields or no unsubscribe link          |

Checks also run inside each model call: an answer that fails them is rejected
before any reviewer sees it, and the call moves one step up its escalation list.

## Model reviewers

- **Cross-vendor by rule.** The reviewer is the first model in `roles.l1_order`
  (or `l3_order`) of `config/models.catalog.yaml` whose vendor differs from the
  author's. A Codex seat is reviewed by Anthropic or Google models, a Claude draft
  by an OpenAI model.
- **Identity stripped.** The reviewer sees the output and the rubric, not which
  model wrote it.
- **Rubrics are files.** Each ticket type has a rubric in
  `config/agents/<agent>/rubrics/`. They are protected paths, so changing what
  "good" means needs the owner's label on the pull request.
- **Feedback loops.** When L1 fails a draft, the workflow can retry one model up
  with the reviewer's reasons as feedback, at most `max_revisions` times. After
  that, the ticket is cancelled or escalated to you, depending on the ticket type.

## Are the reviewers any good?

Every week, `audit:planted` sends 120 planted pull requests through L1 and L3,
some of them seeded with bugs, secrets and scope violations. If either level misses more than three bad ones or blocks more than three good ones, a `merge`
incident opens and merges are frozen until you resolve it. See
[Audit and tuning](audit-and-tuning.md).
