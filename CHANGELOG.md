# Changelog

All notable changes are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/) (0.x: minor versions may change
configuration).

## [Unreleased]

### Added

- `countersign demo`: the whole loop on a throwaway database with a simulated
  model and GitHub, and `docker-compose.demo.yml` to run it with one command.
- A built-in control plane in Postgres. Paperclip is now optional and used when
  `CONTROL_PLANE_URL` is set.
- `countersign ticket list`, `ticket show` and `ticket comment`.
- `countersign inbox`, to read notifications without Telegram.
- `countersign ceiling set --all-levels`.
- A `migrate` service in Docker Compose. The stack starts with only
  `POSTGRES_PASSWORD` and `OPENROUTER_API_KEY`.
- `LOG_LEVEL` for every service.
- Documentation site, architecture overview, concept guides and decision records.

### Changed

- Renamed the project, package, command line and Docker image to Countersign
  (`countersign`). The database schema and `config/platform.yaml` are unchanged.
- The merge commit status is now `countersign/review-gate`.
- Email sending is enabled by `EMAIL_API_KEY` alone.
- The notifier stays idle, instead of restarting, when Telegram is not configured.

## [0.1.0]

The first complete version: review ladder (L0 to L4), publish gate with risk
tiers and earned trust, model gateway with escalation lists, data classes and
spend ceilings, the Engineer's pull-request loop with coding seats, the Reddit
desk, the Chief of Staff with evidence-based pushback, the ads desk (with the
Reddit Ads adapter still a stub), fan-out, bulk email, the utility warehouse,
weekly audits, eval sets, replay, shadow runs and prompt trials, waitlist site,
ledger and P&L, nightly backups with restore tests.

[Unreleased]: https://github.com/mhashirhassan22/countersign/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/mhashirhassan22/countersign/releases/tag/v0.1.0
