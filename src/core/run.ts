import path from "node:path";
import { explainWindow, type NotCompared } from "./diff.js";
import { redactText } from "./redact.js";
import { rankFindings } from "./rules.js";
import type { Store } from "./store.js";
import type { CaseRecord, Change, Config, Finding, ReferenceInfo, RunRecord, Snapshot } from "./types.js";
import { caseId, isWindows, pathKey, sha256, stableStringify, truncate } from "./util.js";

export type Explanation = {
  run: RunRecord;
  pre: Snapshot;
  post: Snapshot;
  reference: Snapshot;
  referenceSource: ReferenceInfo["source"] | "pre";
  /** Everything: during and since, volatile included. Kept for 1.0 JSON consumers. */
  changes: Change[];
  nonVolatileChanges: Change[];
  /** Changed while the command ran. */
  during: Change[];
  /** Already different from the reference before the command started. */
  since: Change[];
  /** Differences that come from the terminal Envidence ran in, not the machine. */
  session: Change[];
  notCompared: NotCompared[];
  findings: Finding[];
};

/** Non-volatile machine-level changes from a list. */
export function machineChanges(changes: Change[]): Change[] {
  return changes.filter((change) => !change.volatile && change.scope !== "session");
}

/** Non-volatile changes that come from the terminal session. */
export function sessionChanges(changes: Change[]): Change[] {
  return changes.filter((change) => !change.volatile && change.scope === "session");
}

export type ExplainOptions = {
  includeVolatile?: boolean;
  reference?: Snapshot | null;
};

export function commandToString(args: string[]): string {
  return args.map(quoteArg).join(" ");
}

export function commandSignature(command: string, cwd: string): string {
  return `CMD-${sha256(stableStringify({ command: command.trim(), cwd: pathKey(path.resolve(cwd)) }))
    .slice(0, 16)
    .toUpperCase()}`;
}

export function explainRun(
  store: Store,
  config: Config,
  run: RunRecord,
  options: ExplainOptions = {},
): Explanation {
  const pre = store.getSnapshot(run.preSnapshot);
  if (!run.postSnapshot) {
    throw new Error(`Run ${run.id} has no post-command snapshot.`);
  }
  const post = store.getSnapshot(run.postSnapshot);
  let reference: Snapshot | null = options.reference ?? null;
  let referenceSource: Explanation["referenceSource"] = options.reference ? "latest" : "pre";
  if (!reference && run.referenceSnapshot) {
    try {
      reference = store.getSnapshot(run.referenceSnapshot);
      referenceSource = run.referenceSnapshot === run.preSnapshot ? "pre" : inferReferenceSource(store, run);
    } catch {
      reference = null;
    }
  }
  if (!reference) {
    reference = pre;
    referenceSource = "pre";
  }

  const window = explainWindow(reference, pre, post, {
    config,
    project: post.project ?? pre.project,
  });
  const changes = [...window.during, ...window.since];
  const nonVolatileChanges = changes.filter((change) => !change.volatile);
  const rankable = options.includeVolatile ? changes : nonVolatileChanges;
  const findings = rankFindings({
    changes: rankable,
    run,
    project: post.project ?? pre.project,
    stderr: run.stderrTail,
    store,
  });
  return {
    run,
    pre,
    post,
    reference,
    referenceSource,
    changes,
    nonVolatileChanges,
    during: window.during,
    since: window.since,
    session: sessionChanges(changes),
    notCompared: window.notCompared,
    findings,
  };
}

function caseSummaryText(explanation: Explanation): string {
  const top = explanation.findings[0];
  if (top) return `Strongest lead: ${top.title} (${top.confidence} confidence, ${top.score}/100).`;
  return explanation.nonVolatileChanges.length === 0
    ? "Nothing on the machine changed during the run or since the reference."
    : "Only background changes were found, so there is nothing to rank.";
}

const FINDINGS_VERSION = "2";

/**
 * Cases opened by 1.0 kept the leads from its old comparison, which counted skipped collectors as removals and
 * mixed terminal differences into machine changes. Work them out again once, so every view shows the same leads
 * as the changes next to them. Returns how many cases were updated.
 */
export function refreshOldCases(store: Store, config: Config): number {
  if (store.getMeta("findingsVersion") === FINDINGS_VERSION) return 0;
  let updated = 0;
  for (const record of store.listCases(100_000)) {
    const run = store.getRun(record.runId);
    if (!run?.postSnapshot) continue;
    try {
      const explanation = explainRun(store, config, run);
      store.saveCase({ ...record, findings: explanation.findings, summary: caseSummaryText(explanation) });
      updated += 1;
    } catch {
      // A case whose snapshots were deleted keeps what it had.
    }
  }
  store.setMeta("findingsVersion", FINDINGS_VERSION);
  return updated;
}

export function openCaseForRun(store: Store, run: RunRecord, explanation: Explanation): CaseRecord {
  const existing = store.caseForRun(run.id);
  if (existing) return existing;
  const title = `Command failed: ${truncate(run.command, 72)}`;
  const summary = caseSummaryText(explanation);
  const record: CaseRecord = {
    id: caseId(),
    title,
    status: "open",
    createdAt: Date.now(),
    closedAt: null,
    runId: run.id,
    referenceSnapshot: explanation.reference.id,
    findings: explanation.findings,
    summary,
    rollbackId: null,
  };
  store.saveCase(record);
  store.logEvent("case.open", {
    caseId: record.id,
    runId: run.id,
    reference: explanation.reference.id,
    topFinding: explanation.findings[0]?.signature ?? null,
  });
  return record;
}

/** Keeps the end of a stream, with known secret shapes removed, for the run record. */
export function tailText(input: string | null | undefined, max = 8192): string | null {
  if (!input) return null;
  const clean = redactText(input);
  if (clean.length <= max) return clean;
  return clean.slice(clean.length - max);
}

function inferReferenceSource(store: Store, run: RunRecord): ReferenceInfo["source"] {
  const success = store.lastSuccess(run.projectId, run.commandSignature);
  if (success?.postSnapshot === run.referenceSnapshot) return "last-success";
  const baseline = store.getActiveBaseline();
  if (baseline?.snapshotId === run.referenceSnapshot) return "baseline";
  try {
    const trigger = store.getSnapshotMeta(run.referenceSnapshot as string)?.trigger;
    if (trigger === "manual" || trigger === "auto" || trigger === "baseline") return "saved";
  } catch {
    // fall through
  }
  return "latest";
}

function quoteArg(value: string): string {
  if (!value) return isWindows ? '""' : "''";
  const safe = /^[A-Za-z0-9_./:@%+=,-]+$/.test(value);
  if (safe) return value;
  if (isWindows) {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}
