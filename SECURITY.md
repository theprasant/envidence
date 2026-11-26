# Security policy

## Reporting a problem

Please don't open a public issue for a security bug. Use GitHub's private
reporting instead: go to the repository's Security tab and choose
"Report a vulnerability". If that isn't available, email the address on my
npm profile with "envidence security" in the subject.

Tell me the version (`evd --version`), your OS, and the steps to reproduce.
I'll reply within a week, and I'll credit you in the changelog unless you'd
rather I didn't.

## Supported versions

Only the latest minor release gets fixes. Right now that is 1.1.x.

## What counts

Things I want to hear about:
- A secret ending up in the store, a report or an export in plain text.
- The dashboard being reachable from another machine or another website.
- `evd restore --apply` or `evd undo` changing something outside your user
  account, or something the plan didn't show.
- The shell hook running anything other than `evd save --auto --quiet`.

The full threat model, including what is out of scope, is in
[docs/SECURITY.md](docs/SECURITY.md).

## How releases are published

Releases are published from GitHub Actions with npm trusted publishing, so
every version on npm has a provenance statement that links it to the commit
and workflow that built it. You can check a release with:

```sh
npm audit signatures
```

The package has no install scripts.
