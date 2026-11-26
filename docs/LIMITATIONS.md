# Limitations

Envidence only knows what it read, when it read it. This is where that falls short.

## Platforms

- Windows 10 and 11 get the most coverage. Services, scheduled tasks, startup items, installed programs, updates
  and WSL are read through PowerShell and only exist on Windows.
- On macOS and Linux it reads env vars, PATH, tools, global packages, ports, the hosts file, config files and the
  project. There is no user and machine split for env vars there, because the OS does not keep one.
- It reads the machine it runs on. Inside WSL, a container or a VM it sees that environment and nothing outside.
  It does not look at CI runners or remote hosts.
- Node.js 24 or newer is required, for the built-in SQLite module.

## What it reads

- Config files come from a fixed list. A tool that keeps its settings somewhere else is invisible.
- Project scans stop after 200 source files and skip files over 512 KB. In a large monorepo some env var
  references will be missed.
- Some fields, such as the process behind a port or some service details, need administrator rights. When a
  collector fails it is marked failed and left out of comparisons, so you see "not compared" instead of a false
  removal.
- Fast snapshots (`--fast`) skip services, tasks, VS Code extensions, cargo and dotnet tools. `evd run` uses fast
  snapshots unless you pass `--full`.
- winget, choco and scoop are not asked for their package lists. Something installed with them shows up under
  installed programs when its installer registers with Windows, and scoop installs usually do not.
- It does not scan executables or check signatures.

## Leads are guesses

- A lead says that something changed and that it plausibly relates to the failure. It cannot say that it caused it.
- The comparison is only as good as the reference. If the last save was taken after the problem started, the
  cause is not in the diff. Saving while things work, or using the shell hook, helps more than anything else.
- Ranking learns over time which kinds of change went along with failures on your machine. A new store has
  nothing to learn from yet.
- It does not look at your code. Git already does that, and the cause is often there.

## Runs

- Only the time between the two snapshots is covered. A change made a second after the command ends shows up next
  time, as a difference from before the run.
- Only the last 8 KB of each output stream is kept, or 256 KB with `--capture-output`.
- `--timeout` stops a command. Passing Ctrl+C through to the command works on a best effort basis on Windows.
- The command runs with your normal rights. It is not sandboxed.

## Dashboard and reports

- The dashboard serves one store, on one machine, to one user. Do not forward its port.
- A report covers one failure. It is a plain HTML file, not encrypted or signed. Files over 3 MB get a warning.
- Redaction works by name and pattern and will miss some secrets.

## Restore

- Only user settings are applied: user env vars and PATH, global npm packages, VS Code extensions, and config files
  in your home folder. Everything else is in the script for you to run.
- Installers, registry edits, Windows updates and changes inside WSL are not planned at all. They are listed as
  steps to do by hand.
- If the machine changed since the plan was made, apply refuses and you need to plan again.
- Installing or removing a package runs that package's own install scripts and may use the network.
- Undo reverses what Envidence did. It does not reverse changes made afterwards by you or other programs.
- Safety snapshots are never cleaned up automatically, so they take space.

## Privacy and security

- The store is not encrypted. Any program running as you, and any administrator, can read it.
- A secret with an ordinary name and an unusual shape can end up in the store or in an unredacted report.
- Env value hashes in exports are not salted, so a short or guessable value can be recovered by trying candidates.
- There is no sync, no team sharing and no hosted version.
