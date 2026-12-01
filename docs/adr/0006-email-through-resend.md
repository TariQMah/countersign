---
title: '0006: Email goes through Resend, one email per segment'
---

# 0006. Email goes through Resend, one email per segment

## Status

Accepted.

## Context

Bulk email needs a reputable sending service, unsubscribe handling and a way to
keep agents from writing one message per person.

## Decision

The publisher sends through Resend's HTTP API (`POST /emails`) when
`EMAIL_API_KEY` is set. The `bulk_email` workflow writes one email per segment,
never per recipient. It adds a signed unsubscribe link, honours suppressions,
writes off-peak when worker models are cheaper, sends at a capped rate, and asks the owner when a send would take the
past seven days above `email.human_above_7d` recipients. The sender sits behind
an `EmailSender` port.

## Consequences

- Another provider can be added by implementing `EmailSender`.
- Personal data stays `data_class: personal`, and recipient addresses are never
  shown to a model.
