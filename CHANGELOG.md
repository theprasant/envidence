# Changelog

All notable changes to Envidence are recorded here.

## 1.1.2 - 2026-11-26

Package metadata only. No command behaves differently.
- Better npm keywords, so the package shows up for searches like env vars, PATH and troubleshooting.

## 1.1.1 - 2026-11-26

### Fixed

- Reports with the default `standard` redaction replaced the project folder with `<project>`. They now show the
  real path with only your home folder shortened, as the docs say. `--redact strict` still hides it.
- Reports also replaced the folder you ran `evd report` from with `<project>`, which could mangle unrelated paths.
  That folder is no longer used.

## 1.1.0 - 2026-11-26

The main reason for this release is a bug that made 1.0 report changes that had nothing to do with the failure.
If you tried 1.0 and the output looked like noise, this is why.

### Fixed

- `evd watch` compared against the snapshot from `evd init` instead of your latest save, and counted anything a
  fast snapshot skips as removed. A failure in a VS Code terminal could list a hundred removed extensions.
  Comparisons now only cover what both snapshots read, and the rest is listed as not compared.
- The reference for a failure is now the last passing run of the same command, or else the newer of your last
  save and your good tag.
- Differences that come from the terminal, such as a VS Code terminal having a different PATH order than Windows
  Terminal, are shown on their own. They no longer count as machine changes or rank as leads, unless the error
  output points at them.
- The dashboard's own port no longer shows up as a change.
- Confidence labels were wrong: two different ranges were both called medium.
- Some redacted values in reports were prefixed with a stray number.
- Restore scripts for bash quoted values wrongly, and `--script restore.sh` on Windows wrote PowerShell. The format
  now follows the file extension.
- The command line and output of a run were stored without redaction. Secrets are now removed before they are
  stored.
- `--capture-output` promised 256 KB but only 8 KB was kept. It now keeps 256 KB.
- `evd gc` ignored `retention.keep` and `retention.olderThanDays`.
- `secretPatterns` in the config did nothing. It now marks matching env var names as secret and removes matching
  text before it is stored or reported.
- `redaction` in the config is now the default for `evd report`, and `noise.ephemeralPorts` can be turned off.
- On macOS and Linux the store folder is now readable only by you, and `config.json` only by you.
- Removing a user or machine env var during a restore left it in the registry with an empty value. It is now
  deleted, and an empty value counts as not set when a plan is checked.
- Running `evd undo` twice undid the undo. It now only picks restores, and says when there is nothing left.
- Failures recorded by 1.0 kept their old leads. They are worked out again the first time 1.1 opens the store.
- `evd restore --apply` and `evd undo` refuse to run on the demo store.

### Added

- `evd status` shows what changed since your last save without saving anything. `--exit-code` makes it usable in
  scripts.
- `evd diff` with no arguments compares your last save with now.
- `evd export` and `evd compare`, for working out why something runs on one machine and not another.
- `evd hook install`, an optional shell hook that saves when you change into a project and something is different.
- `evd show` for any snapshot, run or failure, and `evd tag good`.
- The dashboard has a status page with a button to check the machine now.
- Reports and the dashboard follow your light or dark setting, and have a switch for it.

### Changed

- Commands were renamed to be easier to remember: `snap` is `save`, `watch` is `run`, `baseline set` is
  `tag good`, `rollback` is `restore`, `prune` is `gc` and `case show` is `show`. The old names still work and are
  hidden from the help.
- `evd restore --apply` only changes settings in your own user account. Machine-wide changes and anything that
  needs administrator rights go into the script for you to run.
- The dashboard can no longer apply a restore. The `POST /api/rollback/apply` endpoint is gone.
- Secrets are shown as a length only. 1.0 showed the first and last two characters.
- Redaction recognises more formats, including passwords in any URL scheme, Anthropic, OpenAI, Stripe, Google and
  Slack tokens, Slack and Discord webhooks, and JWTs.
- The report, the dashboard and the docs site share one design and one logo.
- The package no longer ships source maps and drops two unused dependencies, `diff` and `zod`. Releases are
  published from GitHub Actions with npm provenance.
- The settings `collectors.winget`, `rollback.requireConfirmation` and `rollback.safetySnapshot` were removed.
  Nothing read them.
- `evd case` and `evd fingerprint` are hidden from the help. They still work.

## 1.0.1 - 2026-10-26

Documentation and package metadata update.
- Rewrote the README and user guides around installation, daily use, safety, and limits.
- Added repository and issue links to the package metadata.
- Clarified dashboard rollback behavior and how to apply a plan.
- Clarified that real rollback apply and undo have not been validated on a real machine.

No command behavior changed.

## 1.0.0 - 2026-10-25

Initial release.
- Local snapshot store for the machine layer Git does not track.
- `evd init`, `evd snap`, `evd diff`, `evd log`, and `evd fingerprint`.
- `evd watch` for recording a command window and explaining failures.
- Ranked change hypotheses with case files and known-good baselines.
- Self-contained HTML reports with standard, strict, and none redaction levels.
- Local dashboard with session-token protection and rollback previews.
- Rollback plans, generated scripts, confirmation-gated apply, and `evd undo`.
- Store diagnostics, configuration commands, and protected pruning.
- Full Windows 10 and 11 collector set, with a smaller POSIX fallback.

### Notes

- Node.js 24 or newer is required.
- Windows has the broadest collector and rollback coverage.
- Real rollback apply and undo have not been validated on a real machine. Use a dry run and test on a disposable machine before relying on them.

See [Limitations](docs/LIMITATIONS.md) for the complete list.
