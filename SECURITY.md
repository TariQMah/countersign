# Security policy

Countersign holds credentials for model providers, GitHub, email, ad platforms
and cloud storage, and it decides which agent actions reach the outside world.
We take reports about it seriously.

## Reporting a vulnerability

Please do not open a public issue. Report privately through
[GitHub's private vulnerability reporting](https://github.com/mhashirhassan22/countersign/security/advisories/new).

Include what you found, how to reproduce it, and the impact you expect. We aim
to acknowledge a report within three working days and to agree a disclosure
date with you once a fix is ready.

## Supported versions

Security fixes go into the latest release and `main`.

## Scope

Especially interesting:

- Any way for an agent, a prompt or a model response to cause a merge, send,
  publish or spend without the required review records
- Any way for an agent process to read a secret it was not given
- Bypasses of the model spend ceilings or the ad budget
- Injection through Reddit threads, emails or other untrusted input that changes
  what a reviewer or the publisher does

Out of scope: findings that need an already-compromised host or a malicious
administrator, and denial of service against a self-hosted instance.
