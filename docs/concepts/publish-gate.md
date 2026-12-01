---
title: 'The publish gate'
description: 'How Countersign''s publisher decides whether an AI agent''s merge, email, deploy or ad spend runs, waits for owner approval, or is refused.'
---

# The publish gate

The publisher is the only process that holds the credentials to change the
outside world: the GitHub token that can merge, the email API key, the ad
platform keys, the Cloudflare token. Agents ask it to act with a **publish
request**:

```json
{
  "idempotency_key": "merge:<ticket>:<artifact sha256>",
  "business": "demo",
  "actor": "engineer",
  "ticket_id": "…",
  "action_type": "merge",
  "artifact_id": "…",
  "reversible": true,
  "payload": { "repo": "product", "pr_number": 42, "head_sha": "…" }
}
```

## The steps, in order

Each request is stored in `publish_actions` with its outcome. The first step that
fails decides it (`src/publisher/publish.ts`):

1. **Idempotency.** The same key returns the stored result; nothing runs twice.
2. **Handler.** The action type must have a handler (`merge`, `deploy`,
   `email_send`, `ad_campaign_create`, `ad_campaign_pause`, `ad_budget_raise`).
3. **Incidents.** An unresolved incident for this action type freezes it: `frozen`.
4. **Read before acting.** A comment added to the ticket after the agent last read
   it refuses the request: `unread_messages`. You can always stop an agent by
   commenting.
5. **Handler pre-checks.** For example, a merge refuses when the pull request is
   closed or its head moved since review (`pr_not_open`, `head_moved`). An ad
   campaign refuses when it would break the monthly budget.
6. **Tier and reviews.** The tier is computed, the required review levels are
   derived, and any level without a passing review for this exact artifact hash
   refuses the request: `missing_reviews:L1,L3`.
7. **Owner approval.** Tier 2, a handler that needs the owner, or a trust mode of
   `ask_first` creates an approval and notifies you. The request waits as
   `awaiting_owner`.
8. **Execute.** The handler acts, records an outcome, and updates the ticket.

## Risk tiers

From `config/tiers.yaml`, computed by `src/harness/tier.ts`:

| Tier  | When                                                                                       | Needs                         |
| ----- | ------------------------------------------------------------------------------------------ | ----------------------------- |
| **2** | Irreversible, or an `always_owner` action: schema migration, data delete, recurring cost, ad budget raise, pricing change, legal terms | Your approval, every time      |
| **1** | Visible to customers or the public, a `tier1_actions` action (merge, deploy, ad campaign, email send, refund), or a cost above `tier0_max_musd` | L3 review; approval until trust is earned |
| **0** | Internal and cheap                                                                         | The ticket type's checks      |

## Trust is earned per action type

Each business has a **trust mode** per action type:

- `ask_first`: every request waits for your approval.
- `act_then_report`: the publisher acts and tells you afterwards.

Action types in `start_act_then_report` (merge and ad pause by default) start in
`act_then_report`; everything else starts in `ask_first` and moves up after
`clean_approvals_to_earn` (30) approvals in a row with no incident. Opening an
incident resets that action type to `ask_first` with a count of zero.

## Approvals

Approvals arrive as notifications (Telegram or `countersign inbox`):

```text
APPROVAL 2128d60f merge: db/migrations/0042_appointments_index.sql: 1 file changed
```

Decide with `/approve 2128d60f` or `/deny 2128d60f` in Telegram, or
`countersign approve <id>` / `countersign deny <id>`. An approved request
executes and records an **L4** review with you as the reviewer. Approvals expire
after `approval_expiry_days`.

## Incidents

When something goes wrong, open an incident. It freezes that action type:

```bash
countersign incident open --business demo --action email_send --description "Wrong segment"
```

It stays frozen until you resolve the incident with a written report:

```bash
countersign incident resolve <id> --report-file postmortem.md
```

The weekly planted-review test opens a `merge` incident by itself when the
reviewers start missing bugs.
