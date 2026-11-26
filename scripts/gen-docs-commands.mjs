// Writes ../envidencedocs/lib/commands.json from the real `--help` output, so the
// Commands page in the docs always matches the CLI. Run after `npm run build`:
//   node scripts/gen-docs-commands.mjs
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/cli.js");
const out = path.resolve(root, "../envidencedocs/lib/commands.json");
if (!existsSync(cli)) {
  console.error("Build first: npm run build");
  process.exit(1);
}

const help = (...args) =>
  execFileSync(process.execPath, [cli, ...args, "--help"], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  }).trimEnd();

// The top-level help groups commands under plain headings. Read the groups from it
// so the docs keep the same order and wording.
const groups = [];
let current = null;
for (const line of help().split(/\r?\n/)) {
  if (/^[A-Z][a-z]/.test(line) && !line.startsWith("Usage") && !line.includes(",")) {
    if (line === "Options" || line.startsWith("A typical")) {
      current = null;
      continue;
    }
    current = { title: line.trim(), commands: [] };
    groups.push(current);
    continue;
  }
  const match = current && line.match(/^ {2}(\S+)(.*?)\s{2,}(\S.*)$/);
  if (match)
    current.commands.push({ name: match[1], synopsis: `${match[1]}${match[2]}`.trim(), summary: match[3] });
}

const SUBCOMMANDS = { hook: ["print", "install", "uninstall"], config: ["get", "set", "list", "path"] };
for (const group of groups) {
  for (const command of group.commands) {
    command.help = help(command.name);
    const subs = SUBCOMMANDS[command.name];
    if (subs)
      command.subcommands = subs.map((sub) => ({
        name: `${command.name} ${sub}`,
        help: help(command.name, sub),
      }));
  }
}

writeFileSync(out, `${JSON.stringify({ groups }, null, 2)}\n`, "utf8");
console.log(
  `Wrote ${path.relative(root, out)} (${groups.reduce((n, g) => n + g.commands.length, 0)} commands)`,
);
