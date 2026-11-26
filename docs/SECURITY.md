# Security model

Envidence reads a lot about your machine and can change a small part of it when you ask. This page says what it
protects against, how, and what it does not try to protect against. To report a problem, see
[SECURITY.md](../SECURITY.md) in the repository root.

It runs with your normal user rights and is not built for hostile multi-user machines.

## What it tries to guarantee

- Nothing leaves the machine unless you send a report or an export yourself. There are no network calls.
- Reading is read only. Changes only happen through `evd restore --apply`, `evd undo` and `evd hook install`, each
  of which you have to run on purpose.
- The dashboard cannot be reached from another machine or from a website you visit.
- Secrets that look like secrets do not end up readable in the store, a report or an export.

## In scope

- A website trying to reach the local dashboard through DNS rebinding, a forged request or a guessed URL.
- The dashboard being exposed by accident on a shared network.
- A report posted to a public issue with secrets or machine names in it.
- A restore applied to a machine that changed since the plan was made.
- Malformed or path traversal requests against the local server.

## Out of scope

- A hostile program running as you, or an administrator. Either can read the store, the dashboard key and your
  environment directly.
- Malware, compromised dependencies, or someone with physical access.
- What the commands you hand to `evd run` do. Envidence runs them as they are and does not sandbox them.
- Encryption at rest. The store is protected by normal file permissions only.

## The dashboard

`evd ui` starts a Node HTTP server. It is read only: it can show a restore plan but cannot apply one. 1.0 had an
apply endpoint that the interface never used. It was removed in 1.1 so that a stolen key cannot change the machine.

| Control      | How                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Binding      | `127.0.0.1` only. There is no option to listen on another interface.                                                            |
| Key          | 24 random bytes (48 hex characters), new every time the server starts                                                           |
| Key delivery | In the URL fragment, which browsers do not send to servers. Moved to `sessionStorage` and removed from the address bar on load. |
| API access   | Every `/api/` request needs the key in an `X-Envidence-Token` header, compared in constant time. Otherwise `401`.               |
| Host check   | Only `127.0.0.1:<port>` and `localhost:<port>`. Anything else gets `421`, which stops DNS rebinding.                            |
| Origin check | Any `POST` needs a matching `Origin` or gets `403`. There are no `POST` endpoints in 1.1.                                       |
| Static files | Paths must stay inside the built UI folder. NUL bytes and malformed paths are rejected.                                         |
| Headers      | Content security policy with `default-src 'self'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`  |
| Rendering    | React escapes all text. Stored data is never rendered as HTML.                                                                  |
| Storage      | Only the key, in `sessionStorage`. No cookies.                                                                                  |

The key is not a password. Anything that can read your terminal or your browser's session storage can use it.
Stop the server with Ctrl+C when you are done.

## Restore and undo

- `evd restore` only prints a plan. `--script` writes every step to a PowerShell or bash script, chosen by the file
  extension.
- `--apply` only runs steps inside your own user account: user env vars and the user PATH, global npm packages,
  VS Code extensions, and config files inside your home folder. Everything else, including machine env vars,
  services, scheduled tasks, startup items, pip and cargo packages, and anything that needs administrator rights,
  is skipped and left in the script. Envidence never asks for elevation.
- Before applying it asks you to type `restore`, saves a full snapshot that is never cleaned up, and checks that
  every value is still what the plan expects. If anything moved, it stops before changing anything.
- `--yes` skips the question. It is never implied.
- A config file whose saved copy had a secret removed is marked as not restorable, so a restore never writes the
  stripped copy over your real file.
- `evd undo` asks you to type `undo`, saves a snapshot, and reverses only a restore that has not been undone yet.
- Installing or removing an npm package or VS Code extension runs that package's own code and may use the
  network. Read the plan first.

## The shell hook

`evd hook install` adds a block between two marker comments to your PowerShell profile, `~/.bashrc` or
`~/.zshrc`, after copying the profile to a backup. The block only runs `evd save --auto --quiet` in the background
when you change into a folder with a project file. `evd hook print` shows it without installing, and
`evd hook uninstall` removes exactly the marked block.

## Reports and exports

- A report is one HTML file with no outside references. Scripts, styles, data and the logo are inline.
- `standard` redaction removes secrets, the home folder, the computer and user name, and public IP addresses.
  `strict` also removes remaining paths, branch names, commit hashes, project and service names. `none` keeps
  paths and names, says so in a banner at the top, and still removes secrets.
- An export contains tool versions, package versions and env var names. Env values become a short unsalted hash,
  so a guessable value can be recovered by someone who has the file. Secret ones only say that they are set.

Redaction works by name and by pattern. It will miss a secret with an ordinary name and an unusual shape. Read a
report before you post it.

## What is collected

- Collectors only read. Config files come from a fixed list. `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`,
  Docker credentials, browser data and keychains are never read.
- Project scanning stops at `project.maxFiles` files and skips files over `project.maxBytes`. It does not follow
  symlinks and skips dependency and build folders.
- Env values that look secret, by name or by shape, are stored as a salted SHA-256 hash and a length. The salt is
  random per store.
- Command lines and output are stored with known secret shapes removed. Add your own with `secretPatterns`.
- On macOS and Linux the store folder is limited to your user.

The full list is in [PRIVACY.md](PRIVACY.md).

## Known gaps

- No encryption at rest.
- No signed reports or tamper-evident history.
- No sandbox around the commands you run through it.
- Secrets in variables with ordinary names and no recognisable shape are stored as they are.
- Even a strict report can contain details that identify a machine. Read it first.
