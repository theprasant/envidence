import { coverageOf } from "./facts.js";
import { redactHostValue } from "./redact.js";
import type { Coverage, JsonValue, Snapshot } from "./types.js";
import { homeRelative, sha256, stableStringify } from "./util.js";

/**
 * A snapshot reduced to the facts that mean the same thing on two different machines:
 * tool versions, global packages, which env vars exist, project lockfiles. No paths,
 * hostnames, user names or env values leave the machine. Values that might be private
 * are replaced by a short hash so two exports can still say "same" or "different".
 */
export type PortableExport = {
  format: "envidence-export";
  schema: 1;
  createdAt: string;
  envidence: string;
  machine: { os: string; arch: string; build: string; terminal?: string };
  project: { kind: string } | null;
  coverage: Coverage;
  facts: Record<string, JsonValue>;
};

export type PortableDifference = {
  key: string;
  group: string;
  name: string;
  mine: JsonValue;
  theirs: JsonValue;
};

const GROUPS: Record<string, string> = {
  tool: "Tools and runtimes",
  pkg: "Global packages",
  env: "Environment variables",
  path: "PATH",
  project: "Project files",
  shell: "Shell",
  net: "Network",
};

function shortHash(value: string): string {
  return `sha256:${sha256(value).slice(0, 12)}`;
}

/** Hashes an env value after removing the home folder and user name, so the same setting matches across users. */
function envHash(value: string): string {
  return shortHash(redactHostValue(homeRelative(value)).toLowerCase());
}

export function toPortable(snapshot: Snapshot, version: string): PortableExport {
  const facts: Record<string, JsonValue> = {};
  for (const [name, tool] of Object.entries(snapshot.tools)) {
    if (tool.version) facts[`tool:${name}`] = tool.version;
  }
  for (const pkg of snapshot.packages) {
    facts[`pkg:${pkg.manager}:${pkg.name}`] = pkg.version;
  }
  // Persistent env vars only. The current terminal's variables say more about the
  // editor you use than about the machine. Secrets are reduced to "set".
  for (const scope of ["user", "machine"] as const) {
    for (const [name, entry] of Object.entries(snapshot.env[scope])) {
      if (name.toLowerCase() === "path") continue;
      facts[`env:${scope}:${name}`] = entry.secret ? "set (secret)" : envHash(entry.value ?? "");
    }
  }
  if (snapshot.env.user && Object.keys(snapshot.env.user).length === 0) {
    // POSIX has no user/machine registry; fall back to names from the terminal.
    for (const [name, entry] of Object.entries(snapshot.env.effective)) {
      if (name.toLowerCase() === "path" || /^(npm_|TERM|WT_|VSCODE_|SSH_|XDG_|_$)/i.test(name)) continue;
      facts[`env:shell:${name}`] = entry.secret ? "set (secret)" : envHash(entry.value ?? "");
    }
  }
  facts["path:missing-entries"] = snapshot.path.missing.length;
  facts["path:duplicate-entries"] = snapshot.path.duplicates.length;
  facts["shell:executionPolicy"] = snapshot.shell.executionPolicy ?? null;
  facts["shell:powershell"] = snapshot.shell.psVersion ?? null;
  facts["net:proxy"] = Boolean(
    snapshot.network.proxies.winhttp ||
      snapshot.network.proxies.ie ||
      Object.keys(snapshot.network.proxies.env ?? {}).length,
  );
  facts["net:hosts"] = snapshot.network.hostsHash ? shortHash(snapshot.network.hostsHash) : null;
  if (snapshot.project) {
    for (const file of snapshot.project.lockfiles)
      facts[`project:${file.path.replaceAll("\\", "/")}`] = shortHash(file.hash);
    for (const file of snapshot.project.manifests)
      facts[`project:${file.path.replaceAll("\\", "/")}`] = shortHash(file.hash);
  }
  return {
    format: "envidence-export",
    schema: 1,
    createdAt: snapshot.createdAt,
    envidence: version,
    machine: {
      os: snapshot.host.os,
      arch: snapshot.host.arch,
      build: snapshot.host.build,
      terminal: snapshot.shell.host,
    },
    project: snapshot.project ? { kind: snapshot.project.kind } : null,
    coverage: coverageOf(snapshot),
    facts,
  };
}

export function parsePortable(text: string): PortableExport {
  const parsed = JSON.parse(text) as Partial<PortableExport>;
  if (parsed.format !== "envidence-export" || parsed.schema !== 1 || typeof parsed.facts !== "object") {
    throw new Error("This file is not an Envidence export. Create one with `evd export`.");
  }
  return parsed as PortableExport;
}

function sourceOf(key: string): string | null {
  if (key.startsWith("pkg:")) return `packages.${key.split(":")[1]}`;
  if (key.startsWith("tool:")) return "tools";
  if (key.startsWith("project:")) return "project";
  return null;
}

/** Lists facts that differ, leaving out anything one side did not collect. */
export function comparePortable(mine: PortableExport, theirs: PortableExport): PortableDifference[] {
  const keys = new Set([...Object.keys(mine.facts), ...Object.keys(theirs.facts)]);
  const out: PortableDifference[] = [];
  for (const key of keys) {
    const source = sourceOf(key);
    if (source && ((mine.coverage[source] ?? "ok") !== "ok" || (theirs.coverage[source] ?? "ok") !== "ok"))
      continue;
    if (key.startsWith("project:") && (!mine.project || !theirs.project)) continue;
    const a = mine.facts[key] ?? null;
    const b = theirs.facts[key] ?? null;
    if (stableStringify(a) === stableStringify(b)) continue;
    const [prefix = "", ...rest] = key.split(":");
    out.push({ key, group: GROUPS[prefix] ?? prefix, name: rest.join(" "), mine: a, theirs: b });
  }
  return out.sort((x, y) => x.group.localeCompare(y.group) || x.name.localeCompare(y.name));
}
