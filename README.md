# Envidence

[![npm version](https://img.shields.io/npm/v/envidence?color=0f766e)](https://www.npmjs.com/package/envidence)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-0f766e)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-0f766e)](https://github.com/theprasant/envidence/blob/main/LICENSE)

Envidence is a command line tool for bugs that are not in your code. It saves snapshots of your dev machine, and
when a command that used to pass starts failing, it shows you which tool versions, PATH entries, env vars, global
packages or config files are different now.

Everything stays on your machine. There is no account, no telemetry and no network access.

[Documentation](https://envidence.prasant.dev/docs/) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

## Install

```sh
npm install -g envidence
```

Node.js 24 or newer is needed. Windows 10 and 11 get the most coverage. macOS and Linux work with fewer
collectors, see [Limitations](https://envidence.prasant.dev/docs/limitations/).

`evd` and `envidence` are the same command.

## What it looks like

Someone switched Node versions with nvm on Monday. On Thursday the tests fail:

```text
$ evd run -- npm test
✔ Before: SNAP-7Q2K4M (2.1s)

 FAIL  src/parse.test.ts
   TypeError: structuredClone is not a function
x Command finished in 6.4s, exit code 1
✔ After: SNAP-7Q2K5A (2.0s)

RUN-7Q2K4N  exit 1  6.4s, just now

  While it ran  nothing changed on the machine.

  Before it ran  2 differences from your last save (SNAP-7P9X1C "friday", 3 days ago)
  ~ node version (tools)
      24.11.1 -> 16.20.2
  ~ User PATH order changed (path)
      moved C:\Users\me\AppData\Local\nvm\v16.20.2 from position 9 to 1

Leads, strongest first
   1. Node.js version jumped  high 84/100
      Node.js 24.11.1 -> 16.20.2.
      try    Pin node to 24.11.1 or use the version this project expects.
   2. PATH changed  low 31/100

Opened CASE-20261123-4B1E.
```

It splits what changed into two parts: what the command itself changed while it ran, and what was already
different compared with the last time things worked. Differences that only exist in the current terminal, such as
a VS Code terminal with its own PATH, are listed separately so they do not drown out real changes.

## Getting started

```sh
evd init                 # create the store and save the first snapshot
evd run -- npm test      # run a command and record what changed around it
evd why                  # explain the latest failure
```

The commands are modelled on git, so most of them will feel familiar:

```sh
evd save -m "before upgrade"   # like git commit
evd status                     # what changed since the last save
evd diff                       # last save against now
evd log                        # snapshot history
evd tag good                   # mark the latest snapshot as known good
evd show CASE-20261123-4B1E    # a failure, run or snapshot
```

Envidence can only compare against what it recorded. Save while things work, or install the optional
[shell hook](https://envidence.prasant.dev/docs/shell-hook/), which saves when you change into a project folder
and something is different:

```sh
evd hook print     # see what it would add to your profile
evd hook install
```

To see everything without touching your machine, run `evd demo`. It uses made-up data in its own folder.

## Sharing and comparing

`evd report` writes one HTML file about a failure that you can attach to an issue. It works offline and removes
secrets, your home folder and the computer name by default. Use `--redact strict` for public issues.

`evd export` and `evd compare` answer the question "it works on their machine". Export writes tool versions,
packages and env var names (with values hashed) to a file, and compare shows what differs:

```sh
evd export -o mine.json         # on the machine where it works
evd compare mine.json           # on the machine where it does not
```

## Putting things back

```sh
evd restore --case CASE-20261123-4B1E                        # print the plan, change nothing
evd restore --case CASE-20261123-4B1E --script restore.ps1   # save every step as a script
evd restore --case CASE-20261123-4B1E --apply                # apply the safe part
evd undo                                                     # reverse it
```

`--apply` only touches your own user account: user env vars and PATH, global npm packages, VS Code extensions and
config files in your home folder. Machine-wide settings, services and anything that needs administrator rights go
into the script for you to read and run. Before applying, Envidence asks you to confirm, saves a snapshot, and
stops if the machine changed since the plan was made.

## Dashboard

`evd ui` opens a local, read-only dashboard with the same information. It listens on `127.0.0.1` only and needs a
one-time key from the link it opens.

## Privacy

The store is one folder: `%LOCALAPPDATA%\Envidence` on Windows, `~/.local/share/envidence` elsewhere. Set
`ENVIDENCE_HOME` or pass `--store` to use another. Values that look like secrets are kept as a salted hash and a
length, and secrets in command output are removed before it is stored. Delete the folder and everything is gone.
The details are on the [privacy page](https://envidence.prasant.dev/docs/privacy/).

## Commands

| Command                  | What it does                                         |
| ------------------------ | ---------------------------------------------------- |
| `evd init`               | create the store and save the first snapshot         |
| `evd save [-m label]`    | save a snapshot                                      |
| `evd status`             | what changed since your last save                    |
| `evd diff [from] [to]`   | compare two snapshots, or one with now               |
| `evd log`                | list snapshots, runs or failures                     |
| `evd tag good [id]`      | mark a snapshot as known good                        |
| `evd run -- <command>`   | run a command and record what changed around it      |
| `evd why [id]`           | explain a failure, strongest lead first              |
| `evd show [id]`          | show a failure, run or snapshot                      |
| `evd report`             | write a single HTML file about a failure             |
| `evd export` / `compare` | compare this machine with another one                |
| `evd ui`                 | open the local dashboard                             |
| `evd restore`            | plan how to put the machine back, `--apply` to do it |
| `evd undo`               | reverse the last restore                             |
| `evd hook`               | install or remove the shell hook                     |
| `evd doctor`             | check the store and collectors                       |
| `evd config`             | read or change settings                              |
| `evd gc`                 | delete old snapshots, dry run unless `--yes`         |
| `evd demo`               | try it on sample data                                |

`evd <command> --help` lists every option, and the
[command reference](https://envidence.prasant.dev/docs/commands/) has the same text. The 1.0 names (`snap`,
`watch`, `baseline`, `rollback`, `prune`) still work.

## Limits

Leads are ranked guesses, not proof. Envidence only knows what it read and when it read it, so a cause that
happened before your reference snapshot will not show up. Read
[Limitations](https://envidence.prasant.dev/docs/limitations/) before you rely on it.

## Issues

Bugs and ideas go to [GitHub issues](https://github.com/theprasant/envidence/issues). For security problems,
please use private reporting as described in [SECURITY.md](SECURITY.md).

## License

MIT
