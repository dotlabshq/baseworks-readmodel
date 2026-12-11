# Security policy

Please report security issues privately through GitHub's
[Report a vulnerability](https://github.com/dotlabshq/baseworks-readmodel/security/advisories/new) on this
repository, or by email to **security@dotlabs.dev** (English or Turkish). Do not open a public issue.

- We acknowledge within 5 business days and send a first assessment within 15.
- We coordinate disclosure: by default 90 days, or when a fix is released if sooner.
- Good-faith research within this policy is welcome. Please do not degrade a running service, access
  other people's data beyond what is needed to show the issue, or use social engineering.
- Scope: this code and the `@baseworks/readmodel` npm package (declarative read models over an event log). For someone else's
  application that uses the package, report issues in the package, not in that application.
- There is no bug bounty; we credit reporters in the release notes if they wish.

## Supported versions

| Version | Supported |
|---|---|
| 0.4.x, the latest release | yes: fixes ship as a new patch release |
| older than 0.4 | no: upgrade to the latest 0.4.x |

Releases since `@baseworks/readmodel` moved to trusted publishing carry npm provenance; check it with
`npm audit signatures`.
