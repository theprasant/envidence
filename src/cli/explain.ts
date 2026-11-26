import pc from "picocolors";
import type { NotCompared } from "../core/diff.js";
import { type Explanation, machineChanges, sessionChanges } from "../core/run.js";
import type { Store } from "../core/store.js";
import type { Change, Snapshot } from "../core/types.js";
import { formatRelativeTime, truncate } from "../core/util.js";
import type { CliContext } from "./context.js";
import { printFindings } from "./format.js";

/** One line per change, git-style: a +, - or ~ gutter, the label, then before and after. */
export function printChangeLines(context: CliContext, changes: Change[], limit = 30): void {
  const shown = changes.slice(0, limit);
  for (const change of shown) {
    const mark =
      change.kind === "added" ? pc.green("+") : change.kind === "removed" ? pc.red("-") : pc.yellow("~");
    context.logger.raw(`  ${mark} ${change.label} ${pc.dim(`(${change.category})`)}`);
    context.logger.raw(`      ${pc.dim(truncate(change.summary, 160))}`);
  }
  if (changes.length > shown.length) {
    context.logger.raw(
      pc.dim(`  ...and ${changes.length - shown.length} more. Use --json or the dashboard for all of them.`),
    );
  }
}

export function printNotCompared(context: CliContext, items: NotCompared[], hintFull: boolean): void {
  if (items.length === 0) return;
  context.logger.blank();
  const names = items.map((item) => item.label).join(", ");
  context.logger.raw(pc.dim(`  Not compared: ${names}.`));
  const reasons = [...new Set(items.map((item) => item.reason))];
  context.logger.raw(pc.dim(`  Reason: ${reasons.join("; ")}.`));
  if (hintFull && items.some((item) => item.reason.includes("full"))) {
    context.logger.raw(pc.dim("  Add --full to collect them every time."));
  }
}

export function describeSnapshot(store: Store, snapshot: Snapshot): string {
  const meta = store.getSnapshotMeta(snapshot.id);
  const when = meta ? formatRelativeTime(meta.createdAt) : snapshot.createdAt;
  const label = snapshot.label ? ` "${truncate(snapshot.label, 40)}"` : "";
  return `${snapshot.id}${label}, ${when}`;
}

export function describeReference(store: Store, explanation: Explanation): string {
  const { reference, referenceSource } = explanation;
  const where = describeSnapshot(store, reference);
  switch (referenceSource) {
    case "last-success":
      return `the last passing run of this command (${where})`;
    case "baseline":
      return `your good tag (${where})`;
    case "saved":
      return `your last save (${where})`;
    case "pre":
      return "the start of this run";
    default:
      return `the snapshot before this run (${where})`;
  }
}

function terminalNote(before: Snapshot, after: Snapshot): string {
  const a = before.shell.host;
  const b = after.shell.host;
  if (a && b && a !== b) return ` You ran the reference in ${a} and this run in ${b}.`;
  return "";
}

/**
 * Prints a run the way a person reads it: what changed while it ran, what was already
 * different before it started, what only this terminal sees, then the ranked leads.
 */
export function printExplanation(
  context: CliContext,
  explanation: Explanation,
  options: { leads: boolean; limit?: number; all?: boolean },
): void {
  const { logger } = context;
  const pick = (changes: Change[]) => (options.all ? changes : machineChanges(changes));
  const during = pick(explanation.during);
  const since = pick(explanation.since);
  const session = options.all ? [] : sessionChanges([...explanation.during, ...explanation.since]);
  const hidden = explanation.changes.filter((change) => change.volatile).length;
  const limit = options.limit ?? 12;

  logger.blank();
  if (during.length === 0) {
    logger.raw(`  ${pc.bold("While it ran")}  nothing changed on the machine.`);
  } else {
    logger.raw(`  ${pc.bold("While it ran")}  ${during.length} change${during.length === 1 ? "" : "s"}`);
    printChangeLines(context, during, limit);
  }

  if (explanation.referenceSource !== "pre") {
    logger.blank();
    const reference = describeReference(context.store, explanation);
    if (since.length === 0) {
      logger.raw(`  ${pc.bold("Before it ran")}  no machine differences from ${reference}.`);
    } else {
      logger.raw(
        `  ${pc.bold("Before it ran")}  ${since.length} difference${since.length === 1 ? "" : "s"} from ${reference}`,
      );
      printChangeLines(context, since, limit);
    }
  }

  if (session.length > 0) {
    logger.blank();
    logger.raw(
      `  ${pc.bold("This terminal")}  ${session.length} difference${session.length === 1 ? "" : "s"} that only this shell sees.${terminalNote(explanation.reference, explanation.pre)}`,
    );
    logger.raw(
      pc.dim("  Your saved user and machine settings are unchanged. A new terminal may not see these."),
    );
    printChangeLines(context, session, Math.min(limit, 8));
  }

  printNotCompared(context, explanation.notCompared, true);
  if (hidden > 0 && !options.all) {
    logger.raw(
      pc.dim(
        `  ${hidden} background change${hidden === 1 ? "" : "s"} hidden (ports, clocks, editor variables). Use --all to see them.`,
      ),
    );
  }

  if (options.leads && explanation.findings.length > 0) {
    printFindings(context, explanation.findings, { limit: 5 });
  }
}
