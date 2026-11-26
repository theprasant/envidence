import { coverageOf, factsFromSnapshot, sourceLabel } from "./facts.js";
import type {
  Category,
  Change,
  ChangeKind,
  ChangeOrigin,
  ChangeScope,
  Config,
  Coverage,
  JsonValue,
  ProjectContext,
  Snapshot,
} from "./types.js";
import { sha256, stableStringify, truncate } from "./util.js";

export type DiffOptions = {
  config?: Config;
  project?: ProjectContext | null;
  origin?: ChangeOrigin;
};

const PATH_LABELS: Record<string, string> = {
  user: "User PATH",
  machine: "Machine PATH",
  effective: "Effective PATH",
  duplicates: "PATH duplicates",
  missing: "Missing PATH entries",
};

const SET_ARRAY_PATHS = new Set(["duplicates", "missing"]);

export type NotCompared = {
  source: string;
  label: string;
  reason: string;
};

export type Comparison = {
  changes: Change[];
  /** Sources left out because one side did not collect them. */
  notCompared: NotCompared[];
};

export function diffSnapshots(before: Snapshot, after: Snapshot, options: DiffOptions = {}): Change[] {
  return compareSnapshots(before, after, options).changes;
}

/**
 * Compares two snapshots fact by fact. A fact is only compared when its collector ran
 * successfully in both snapshots. Otherwise a fast snapshot taken after a full one would
 * report every VS Code extension, service and scheduled task as removed.
 */
export function compareSnapshots(before: Snapshot, after: Snapshot, options: DiffOptions = {}): Comparison {
  const beforeFacts = factsFromSnapshot(before);
  const afterFacts = factsFromSnapshot(after);
  const beforeCoverage = coverageOf(before);
  const afterCoverage = coverageOf(after);
  const comparable = (source: string) =>
    (beforeCoverage[source] ?? "ok") === "ok" && (afterCoverage[source] ?? "ok") === "ok";
  const sameProject = Boolean(before.project && after.project && before.project.id === after.project.id);
  const keys = new Set([...beforeFacts.keys(), ...afterFacts.keys()]);
  const project = options.project ?? after.project ?? before.project;
  const origin = options.origin ?? "observed-during";
  const ownPort = options.config?.ui.port;
  const changes: Change[] = [];

  for (const key of keys) {
    const beforeFact = beforeFacts.get(key);
    const afterFact = afterFacts.get(key);
    const fact = afterFact ?? beforeFact;
    if (!fact) continue;
    if (!comparable(fact.source)) continue;
    if (fact.category === "project" && !sameProject) continue;

    if (fact.category === "path" && Array.isArray(fact.value)) {
      const beforeArray = Array.isArray(beforeFact?.value) ? beforeFact.value.map(String) : [];
      const afterArray = Array.isArray(afterFact?.value) ? afterFact.value.map(String) : [];
      changes.push(
        ...sequenceChanges({
          category: "path",
          path: fact.path,
          before: beforeArray,
          after: afterArray,
          origin,
          allowReorder: !SET_ARRAY_PATHS.has(fact.path),
          volatile: fact.volatile,
          scope: fact.scope,
        }),
      );
      continue;
    }

    const beforeValue = beforeFact?.value ?? null;
    const afterValue = afterFact?.value ?? null;
    if (stableStringify(beforeValue) === stableStringify(afterValue)) continue;

    const kind = !beforeFact ? "added" : !afterFact ? "removed" : "changed";
    if (kind === "changed" && fact.category === "disks" && !diskChangeSignificant(beforeValue, afterValue)) {
      continue;
    }
    if (noiseDrop(fact.category, fact.path, beforeValue, afterValue, project, options.config)) continue;
    if (fact.category === "listeners" && isOwnListener(fact.path, afterValue ?? beforeValue, ownPort))
      continue;
    const udpNoise =
      fact.category === "listeners" &&
      fact.path.startsWith("udp.") &&
      !(project?.ports ?? []).includes(Number(fact.path.split(".")[1]));
    changes.push(
      makeChange({
        category: fact.category,
        path: fact.path,
        kind,
        before: beforeValue,
        after: afterValue,
        origin,
        label: describeChange(fact.category, fact.path, "label"),
        summary: describeChange(fact.category, fact.path, "summary", beforeValue, afterValue, kind),
        volatile: fact.volatile || fact.category === "time" || fact.category === "disks" || udpNoise,
        scope: fact.scope,
      }),
    );
  }

  const settled = settleScopes(changes, beforeFacts, afterFacts);
  return {
    changes: settled.sort((a, b) => {
      const category = a.category.localeCompare(b.category);
      return category !== 0 ? category : a.path.localeCompare(b.path);
    }),
    notCompared: listNotCompared(before, after, beforeCoverage, afterCoverage, sameProject),
  };
}

/**
 * Decides which changes come from the terminal session and which from the machine, and
 * drops session copies of a persistent change (a user env var that changed shows up in
 * both the user registry and the current environment).
 */
function settleScopes(
  changes: Change[],
  beforeFacts: ReturnType<typeof factsFromSnapshot>,
  afterFacts: ReturnType<typeof factsFromSnapshot>,
): Change[] {
  const isPersistentPath = (change: Change) =>
    change.category === "path" && (change.path.startsWith("user.") || change.path.startsWith("machine."));
  const persistentPathChanged = changes.some(isPersistentPath);
  const persistentEnv = new Set(
    changes
      .filter((change) => change.category === "env" && !change.path.startsWith("effective."))
      .map((change) => change.path.split(".").slice(1).join(".").toLowerCase()),
  );
  const persistentPathEntries = new Set(
    changes
      .filter((change) => isPersistentPath(change) && change.kind !== "reordered")
      .map((change) => `${change.kind}:${String(change.after ?? change.before).toLowerCase()}`),
  );

  const out: Change[] = [];
  for (const change of changes) {
    if (change.category === "env" && change.path.startsWith("effective.")) {
      const name = change.path.slice("effective.".length).toLowerCase();
      if (persistentEnv.has(name)) continue;
    }
    if (change.category === "path" && change.path.startsWith("effective.") && change.kind !== "reordered") {
      const entry = `${change.kind}:${String(change.after ?? change.before).toLowerCase()}`;
      if (persistentPathEntries.has(entry)) continue;
    }
    if (change.category === "tools" || change.category === "runtimes") {
      const [tool = "", field = ""] = change.path.split(".");
      const resolvedKey = `${change.category}:${tool}.resolved`;
      const beforeResolved = beforeFacts.get(resolvedKey)?.value ?? null;
      const afterResolved = afterFacts.get(resolvedKey)?.value ?? null;
      const sameBinary =
        beforeResolved !== null && stableStringify(beforeResolved) === stableStringify(afterResolved);
      // Same executable with a new version means the tool was upgraded on disk. A change
      // to the persistent PATH also makes a new resolution a real machine change.
      const machine = (field === "version" && sameBinary) || persistentPathChanged;
      out.push({ ...change, scope: machine ? "machine" : "session" });
      continue;
    }
    out.push(change);
  }
  return out;
}

function listNotCompared(
  before: Snapshot,
  after: Snapshot,
  beforeCoverage: Coverage,
  afterCoverage: Coverage,
  sameProject: boolean,
): NotCompared[] {
  const out: NotCompared[] = [];
  const sources = new Set([...Object.keys(beforeCoverage), ...Object.keys(afterCoverage)]);
  for (const source of sources) {
    const a = beforeCoverage[source] ?? "ok";
    const b = afterCoverage[source] ?? "ok";
    if (a === "ok" && b === "ok") continue;
    // Both snapshots skipped it on purpose, for example two fast snapshots.
    if (a === "skipped" && b === "skipped") continue;
    const reason =
      a === "failed" || b === "failed"
        ? "the collector failed in one snapshot"
        : before.profile !== after.profile
          ? `only the ${a === "ok" ? before.profile : after.profile} snapshot collects it`
          : "one snapshot did not collect it";
    out.push({ source, label: sourceLabel(source), reason });
  }
  if (!sameProject && (before.project || after.project)) {
    out.push({
      source: "project",
      label: "project files",
      reason:
        before.project && after.project
          ? "the snapshots were taken in different projects"
          : "only one snapshot was taken inside a project",
    });
  }
  return out.sort((x, y) => x.label.localeCompare(y.label));
}

function isOwnListener(factPath: string, value: JsonValue, ownPort: number | undefined): boolean {
  if (!ownPort) return false;
  const [protocol, port] = factPath.split(".");
  if (protocol !== "tcp" || Number(port) !== ownPort) return false;
  const processName =
    value && typeof value === "object" && !Array.isArray(value) ? String(value.processName ?? "") : "";
  return /^node(\.exe)?$/i.test(processName);
}

export type WindowChanges = {
  /** Changed while the command ran: pre to post. */
  during: Change[];
  /** Already different before the command started: reference to pre. */
  since: Change[];
  notCompared: NotCompared[];
};

/**
 * The two questions a failed run needs answered, kept apart: what the command changed
 * while it ran, and what was already different from the reference before it started.
 */
export function explainWindow(
  reference: Snapshot,
  pre: Snapshot,
  post: Snapshot,
  options: DiffOptions = {},
): WindowChanges {
  const during = compareSnapshots(pre, post, { ...options, origin: "observed-during" });
  const since =
    reference.id === pre.id
      ? { changes: [], notCompared: [] }
      : compareSnapshots(reference, pre, { ...options, origin: "pre-existing" });
  const seen = new Set<string>();
  const merged: NotCompared[] = [];
  for (const item of [...since.notCompared, ...during.notCompared]) {
    if (seen.has(item.source)) continue;
    seen.add(item.source);
    merged.push(item);
  }
  return { during: during.changes, since: since.changes, notCompared: merged };
}

/** Kept for 1.0 callers. Prefer explainWindow, which keeps the two lists apart. */
export function buildCaseChanges(
  reference: Snapshot,
  pre: Snapshot,
  post: Snapshot,
  options: DiffOptions = {},
): Change[] {
  const window = explainWindow(reference, pre, post, options);
  return [...window.during, ...window.since];
}

export function changeKey(change: Pick<Change, "category" | "path">): string {
  return `${change.category}:${change.path}`;
}

type SequenceInput = {
  category: Category;
  path: string;
  before: string[];
  after: string[];
  origin: ChangeOrigin;
  allowReorder: boolean;
  volatile?: boolean;
  scope?: ChangeScope;
};

function sequenceChanges(input: SequenceInput): Change[] {
  const beforeCounts = countEntries(input.before);
  const afterCounts = countEntries(input.after);
  const label = PATH_LABELS[input.path] ?? `${input.path} PATH`;
  const changes: Change[] = [];
  const allEntries = new Set([...beforeCounts.keys(), ...afterCounts.keys()]);
  for (const entry of allEntries) {
    const beforeCount = beforeCounts.get(entry) ?? 0;
    const afterCount = afterCounts.get(entry) ?? 0;
    if (afterCount > beforeCount) {
      for (let occurrence = beforeCount; occurrence < afterCount; occurrence += 1) {
        changes.push(
          makeChange({
            category: input.category,
            path: `${input.path}.added.${entry}.${occurrence}`,
            kind: "added",
            before: null,
            after: entry,
            origin: input.origin,
            label: `${label} entry added`,
            summary: `+ ${entry}`,
            volatile: input.volatile,
            scope: input.scope,
          }),
        );
      }
    } else if (beforeCount > afterCount) {
      for (let occurrence = afterCount; occurrence < beforeCount; occurrence += 1) {
        changes.push(
          makeChange({
            category: input.category,
            path: `${input.path}.removed.${entry}.${occurrence}`,
            kind: "removed",
            before: entry,
            after: null,
            origin: input.origin,
            label: `${label} entry removed`,
            summary: `- ${entry}`,
            volatile: input.volatile,
            scope: input.scope,
          }),
        );
      }
    }
  }

  if (input.allowReorder && input.before.length > 0 && input.after.length > 0) {
    const common = lcs(input.before, input.after);
    const lcsCounts = countEntries(common);
    const beforeIndex = indexOf(input.before);
    const afterIndex = indexOf(input.after);
    const candidates = new Set<string>();
    for (const [entry, afterCount] of afterCounts) {
      const commonCount = Math.min(beforeCounts.get(entry) ?? 0, afterCount);
      if (commonCount <= 0) continue;
      if ((lcsCounts.get(entry) ?? 0) < commonCount) candidates.add(entry);
    }
    for (const entry of candidates) {
      changes.push(
        makeChange({
          category: input.category,
          path: `${input.path}.moved.${entry}`,
          kind: "reordered",
          before: beforeIndex.has(entry) ? `position ${(beforeIndex.get(entry) ?? 0) + 1}` : null,
          after: afterIndex.has(entry) ? `position ${(afterIndex.get(entry) ?? 0) + 1}` : null,
          origin: input.origin,
          label: `${label} order changed`,
          summary: `moved ${entry} from position ${(beforeIndex.get(entry) ?? 0) + 1} to ${(afterIndex.get(entry) ?? 0) + 1}`,
          volatile: input.volatile,
          scope: input.scope,
        }),
      );
    }
  }
  return changes;
}

function makeChange(input: {
  category: Category;
  path: string;
  kind: ChangeKind;
  before: JsonValue;
  after: JsonValue;
  origin: ChangeOrigin;
  label: string;
  summary: string;
  volatile?: boolean;
  scope?: ChangeScope;
}): Change {
  const signature = `CHG-${sha256(
    stableStringify({
      category: input.category,
      path: input.path,
      kind: input.kind,
      before: input.before,
      after: input.after,
    }),
  )
    .slice(0, 20)
    .toUpperCase()}`;
  return {
    signature,
    category: input.category,
    path: input.path,
    kind: input.kind,
    before: input.before,
    after: input.after,
    origin: input.origin,
    label: input.label,
    summary: input.summary,
    volatile: input.volatile,
    scope: input.scope ?? "machine",
  };
}

function noiseDrop(
  category: Category,
  factPath: string,
  before: JsonValue,
  after: JsonValue,
  project: ProjectContext | null | undefined,
  config: Config | undefined,
): boolean {
  if (category === "env") {
    const name = factPath.split(".").slice(1).join(".");
    if (["_", "SHLVL", "PWD", "OLDPWD", "RANDOM", "SECONDS"].includes(name)) return true;
  }
  if (category === "listeners") {
    const port = Number(factPath.split(".")[1] ?? 0);
    const ephemeral = config?.noise.ephemeralPorts !== false && port >= 49152;
    if (ephemeral && !(project?.ports ?? []).includes(port)) return true;
  }
  if (category === "services") {
    if ((config?.noise.ignoreServices ?? []).includes(factPath)) return true;
  }
  if (category === "disks") {
    if (!diskChangeSignificant(before, after)) return true;
  }
  for (const pattern of config?.noise.ignore ?? []) {
    try {
      if (new RegExp(pattern, "i").test(`${category}:${factPath}`)) return true;
    } catch {
      // Ignore invalid user patterns rather than failing a diff.
    }
  }
  return false;
}

function diskChangeSignificant(before: JsonValue, after: JsonValue): boolean {
  if (!isRecord(before) || !isRecord(after)) return true;
  const beforeTotal = Number(before.totalBytes ?? 0);
  const afterTotal = Number(after.totalBytes ?? 0);
  if (beforeTotal !== afterTotal) return true;
  const beforeFree = Number(before.freeBytes ?? 0);
  const afterFree = Number(after.freeBytes ?? 0);
  const delta = Math.abs(afterFree - beforeFree);
  if (delta < 500 * 1024 * 1024) return false;
  const beforePct = beforeTotal > 0 ? (beforeFree / beforeTotal) * 100 : 100;
  const afterPct = afterTotal > 0 ? (afterFree / afterTotal) * 100 : 100;
  const beforeBucket = diskBucket(beforeFree, beforePct);
  const afterBucket = diskBucket(afterFree, afterPct);
  return beforeBucket !== afterBucket || delta >= 500 * 1024 * 1024;
}

function diskBucket(freeBytes: number, freePercent: number): number {
  if (freePercent < 5 || freeBytes < 2 * 1024 ** 3) return 2;
  if (freePercent < 10) return 1;
  return 0;
}

function describeChange(
  category: Category,
  path: string,
  mode: "label" | "summary",
  before?: JsonValue,
  after?: JsonValue,
  kind?: ChangeKind,
): string {
  if (mode === "summary") {
    if (kind === "added") return `added ${formatValue(after)}`;
    if (kind === "removed") return `removed ${formatValue(before)}`;
    return `${formatValue(before)} -> ${formatValue(after)}`;
  }
  switch (category) {
    case "env": {
      const [scope, ...rest] = path.split(".");
      return `${scope === "effective" ? "Effective" : scope === "machine" ? "Machine" : "User"} environment variable ${rest.join(".")}`;
    }
    case "path": {
      const parts = path.split(".");
      const base = PATH_LABELS[parts[0] ?? ""] ?? "PATH";
      return parts[1] === "added"
        ? `${base} entry added`
        : parts[1] === "removed"
          ? `${base} entry removed`
          : parts[1] === "moved"
            ? `${base} order changed`
            : base;
    }
    case "runtimes":
    case "tools": {
      const [name, field] = path.split(".");
      return `${humanName(name ?? "Tool")} ${field === "version" ? "version" : "path"}`;
    }
    case "packages": {
      const [manager, ...name] = path.split(".");
      return `${manager} package ${name.join(".")}`;
    }
    case "services":
      return `Service ${path}`;
    case "startup":
      return `Startup item ${path.split(".").slice(1).join(".")}`;
    case "tasks":
      return `Scheduled task ${path.split("\\").pop() ?? path}`;
    case "listeners": {
      const [protocol, port] = path.split(".");
      return `Listener ${protocol?.toUpperCase()}:${port}`;
    }
    case "programs":
      return `Program ${path}`;
    case "hotfixes":
      return `Hotfix ${path}`;
    case "network":
      return `Network ${path.replaceAll(".", " ")}`;
    case "configs":
      return `Config ${fileName(path.replace(/\.(hash|missing)$/, ""))}`;
    case "shell":
      return path.startsWith("profiles.")
        ? `PowerShell profile ${fileName(path.slice("profiles.".length))}`
        : `Shell ${path}`;
    case "time":
      return `Time ${path}`;
    case "disks":
      return `Disk ${path}`;
    case "wsl":
      return `WSL ${path.split(".")[0]}`;
    case "project":
      if (path.startsWith("manifest.")) return `Project manifest ${fileName(path.slice("manifest.".length))}`;
      if (path.startsWith("lockfile.")) return `Lockfile ${fileName(path.slice("lockfile.".length))}`;
      if (path.startsWith("config.")) return `Project config ${fileName(path.slice("config.".length))}`;
      if (path.startsWith("git.")) return `Project git ${path.slice("git.".length)}`;
      return `Project ${path}`;
    case "host":
      return `Host ${path}`;
    default:
      return `${category} ${path}`;
  }
}

function formatValue(value: JsonValue | undefined): string {
  if (value === null || value === undefined) return "none";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const shown = value
      .slice(0, 5)
      .map((item) => formatValue(item))
      .join(", ");
    return `[${shown}${value.length > 5 ? `, +${value.length - 5} more` : ""}]`;
  }
  if (typeof value === "object") {
    if ("secret" in value && value.secret) {
      return "hidden value";
    }
    return truncate(JSON.stringify(value), 180);
  }
  return truncate(String(value), 180);
}

function humanName(input: string): string {
  if (!input) return input;
  const known = ["npm", "npx", "pnpm", "pip", "uv", "git", "gh", "wsl", "aws", "az", "php"];
  if (known.includes(input)) return input;
  if (input === "node") return "Node.js";
  return input.charAt(0).toUpperCase() + input.slice(1);
}

function fileName(input: string): string {
  return input.replaceAll("\\", "/").split("/").pop() ?? input;
}

function countEntries(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function indexOf(values: string[]): Map<string, number> {
  const out = new Map<string, number>();
  values.forEach((value, index) => {
    if (!out.has(value)) out.set(value, index);
  });
  return out;
}

function lcs(left: string[], right: string[]): string[] {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  const cell = (i: number, j: number): number => table[i]?.[j] ?? 0;
  for (let i = 1; i < rows; i += 1) {
    const row = table[i] as number[];
    for (let j = 1; j < cols; j += 1) {
      row[j] =
        left[i - 1] === right[j - 1] ? cell(i - 1, j - 1) + 1 : Math.max(cell(i - 1, j), cell(i, j - 1));
    }
  }
  const out: string[] = [];
  let i = left.length;
  let j = right.length;
  while (i > 0 && j > 0) {
    if (left[i - 1] === right[j - 1]) {
      out.push(left[i - 1] as string);
      i -= 1;
      j -= 1;
    } else if (cell(i - 1, j) >= cell(i, j - 1)) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return out.reverse();
}

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
