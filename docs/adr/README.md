---
title: 'Architecture decision records'
description: 'Why Countersign is built the way it is, one decision per record.'
---

# Architecture decision records

Each record states one decision, the context that forced it, and what it costs.
To propose a change to a decision, open an issue that links the record.

| #    | Decision |
| ---- | -------- |
| 0001 | [Tickets behind a port, with Paperclip optional](0001-pluggable-control-plane.md) |
| 0002 | [Every model call goes through one gateway](0002-one-model-gateway.md) |
| 0003 | [The publisher holds the keys, and checks reviews first](0003-publisher-holds-the-keys.md) |
| 0004 | [Start every call on the cheapest model that could do it](0004-cheapest-model-first.md) |
| 0005 | [A human posts every Reddit reply](0005-humans-post-on-reddit.md) |
| 0006 | [Email goes through Resend, one email per segment](0006-email-through-resend.md) |
| 0007 | [Reddit Ads: the adapter is a stub until it can be verified](0007-reddit-ads-adapter.md) |
| 0008 | [Money is integer micro-dollars](0008-integer-microdollars.md) |
| 0009 | [What judges the agents is protected from the agents](0009-protected-paths.md) |
| 0010 | [Coded workflows over open agent loops](0010-coded-workflows-over-agent-loops.md) |
