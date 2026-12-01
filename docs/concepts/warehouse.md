---
title: 'The utility warehouse'
description: 'A shared, tested library of deterministic utilities that AI coding agents must search before writing new scripts, with a contribution gate, a dependency allowlist and health checks.'
---

# The utility warehouse

Agents rewrite the same scripts over and over: deduplicate a CSV, normalise
phone numbers, parse a date column. Each rewrite costs tokens and brings fresh
bugs. The warehouse is one indexed folder of small, tested, deterministic
utilities that agents **search before they build**.

```text
warehouse/
  index.json                 # generated: name, summary, tags, version, schema
  allowlist.lock             # npm packages utilities may import (starts empty)
  utilities/
    csv_dedupe/
      card.yaml              # what it does, input and output schema, side_effects: none
      run.ts                 # reads JSON on stdin, writes JSON on stdout
tests/warehouse/csv_dedupe.test.ts
```

## How agents use it

Coding seats get MCP tools for their run:

- `find_utility(query)`: word search over names, summaries and tags. Returns up to
  `search_max_results` matches with a score of at least `search_min_score`.
- `call_utility(name, input)`: validates the input against the card's schema and
  runs the compiled utility in an empty temporary directory, with only `PATH` set,
  a timeout and an output limit. Each call is recorded.
- `note_candidate(name, description)`: "I needed this and it did not exist." The
  third use of the same candidate opens a ticket to contribute it to the platform
  repository.

A seat run whose diff adds a script without calling `find_utility` first gets a
`no_search` audit flag.

## Contribution gate

The `warehouse-gate` CI job checks every changed utility:

- a valid card, with `side_effects: none`,
- a test file that passes,
- imports only from Node.js built-ins and `warehouse/allowlist.lock`,
- no business names, allowed domains, secrets, emails or phone numbers,
- not a near-duplicate of an existing card (word overlap below `duplicate_score`),
- 200 KB or less.

Adding a package to the allowlist needs a passing
`countersign warehouse lib-check <name>@<version>`: first published more than a
year ago, a release in the last 180 days, at least 50,000 weekly downloads, a
permissive licence, at most 5 MB unpacked, and no high or critical advisory. The
allowlist is a protected path, so a maintainer must also approve the change.

## Health

`warehouse:health` runs daily:

- A new or changed utility starts as `trial`. It becomes `stable` after
  `stable_after_ok_calls` successful calls in a row.
- It is `quarantined` when more than `quarantine_fail_share` of its recent calls
  fail, and a "fix or remove" ticket is opened.
- It is `archived` after `archive_after_days` without use.
