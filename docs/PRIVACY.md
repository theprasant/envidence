# Privacy

Envidence keeps what it records on the machine that recorded it. There is no account, no sync, no telemetry, no
crash reporting and no update check.

It never contacts a server itself. The network is only used when:
- a command you run through `evd run` uses it, or
- `evd restore --apply` installs an npm package or VS Code extension.

## The store

Everything is in one folder:

```text
<store>/
  config.json   settings, and the random salt used to hash secrets
  db.sqlite     snapshots, runs, failures, tags, restores and a log of what Envidence did
  objects/      compressed snapshot data and saved copies of config files
  logs/         reserved for local logs
```

The default is `%LOCALAPPDATA%\Envidence` on Windows and `$XDG_DATA_HOME/envidence` (usually
`~/.local/share/envidence`) on macOS and Linux. Set `ENVIDENCE_HOME` or pass `--store <folder>` to use another.

On macOS and Linux the folder is readable only by your user and `config.json` only by you. On Windows the default
folder is inside your own profile.

Reports and exports are separate files written where you choose.

## What a snapshot holds

| Data            | Examples                                                                                                                    | Notes                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Host            | computer name, user name, OS, build, architecture, time zone, uptime                                                        |                                  |
| Env vars        | names and values, user and machine level on Windows, and the current terminal                                               | secret-looking values are hashed |
| PATH            | entries in order, duplicates, folders that do not exist                                                                     | order matters                    |
| Tools           | Node, npm, Python, Rust, .NET, Go, Java, Git, PowerShell and others                                                         | version and which file runs      |
| Global packages | npm, pip, cargo, dotnet, VS Code extensions                                                                                 | names and versions               |
| Windows system  | services, startup items, scheduled tasks, installed programs, updates, WSL                                                  | full snapshots on Windows only   |
| Network         | listening ports and the process behind each, DNS, proxy, hosts file                                                         |                                  |
| Config files    | git, npm, cargo, pip, shell profiles, VS Code settings and a few others                                                     | stored with secrets removed      |
| Project         | manifest and lockfile hashes, scripts, dependency names, env var names used, ports, Compose services, git branch and commit | no source text                   |

Collectors only read. A collector that fails is noted in the snapshot and left out of comparisons.

## Secrets

Envidence treats a value as secret when its name looks like one (it contains `TOKEN`, `SECRET`, `PASSWORD`,
`API_KEY`, `AUTH`, `CREDENTIAL`, `DSN`, `WEBHOOK` and similar) or when the value has a known shape: GitHub, GitLab,
npm, Stripe, OpenAI, Anthropic, Slack, Google and AWS keys, JWTs, private keys, Slack and Discord webhooks, and
passwords inside URLs such as `postgres://user:pass@host`.
- **Env vars.** Only a salted SHA-256 hash and the length are stored. That is enough to notice that a token
  changed. The salt is random per store, but it sits in the same folder, so a short or guessable value can still
  be found by trying candidates.
- **Config files.** Lines that assign a secret-looking key, and any known secret shape, are replaced with
  `<redacted>` in the saved copy. A file that needed this is marked as not restorable. Files over 256 KiB and binary
  files are hashed but not saved.
- **Command lines and output.** Known secret shapes are replaced before they are stored.

Your own formats can be added as regular expressions:

```sh
evd config set secretPatterns '["^ACME_", "acme_[a-z0-9]{32}"]'
```

A secret in a variable with an ordinary name and no recognisable shape is stored as it is. Use a secret manager
for anything valuable.

## Command output

`evd run` stores the command line, exit code, timing, and the last 8 KB of stdout and stderr, or 256 KB with
`--capture-output`. Secrets are removed by pattern first. Output can still contain paths, user names and internal
host names.

## Project scanning

The scan stays inside the project folder. It stores hashes of manifests and lockfiles, dependency names and
scripts, env var names from `.env` files, and which env var names the source refers to, with line numbers. It
does not store source text. `node_modules`, `.git`, `dist`, `build` and similar folders are skipped.

## Reports and exports

`evd report` writes one HTML file with everything inline. The default redaction removes secrets, your home
folder, the computer and user name, and public IP addresses. `--redact strict` also removes paths, branch names and
project names. `--redact none` keeps them, says so at the top, and still removes secrets.

`evd export` writes tool versions, package versions and env var names. Env values are replaced with a short hash
so two exports can be compared. That hash is not salted, so a guessable value can be recovered from it. Secret
values only say that they are set.

## Deleting

`evd gc` deletes old snapshots according to `retention.keep` (50) and `retention.olderThanDays` (30). It only
lists what it would delete until you add `--yes`. Tagged snapshots, snapshots used by a run or failure, and
safety snapshots from restores are kept.

To delete everything, delete the store folder:

```powershell
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Envidence"
```

```sh
rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/envidence"
```

If you installed the shell hook, `evd hook uninstall` removes it from your profile. Reports and exports are normal
files and have to be deleted separately.
