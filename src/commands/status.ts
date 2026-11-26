import type { Command } from "commander";
import pc from "picocolors";
import { capture, pickProfile } from "../cli/capture.js";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { describeSnapshot, printChangeLines, printNotCompared } from "../cli/explain.js";
import { type Comparison, compareSnapshots } from "../core/diff.js";
import { machineChanges, sessionChanges } from "../core/run.js";
import type { Change, Snapshot } from "../core/types.js";

type StatusOptions = {
  fast?: boolean;
  full?: boolean;
  save?: boolean;
  all?: boolean;
  exitCode?: boolean;
  short?: boolean;
};

export function registerStatus(program: Command): void {
  program
    .command("status")
    .alias("st")
    .description("Show what changed on this machine since your last save (like git status)")
    .option("--fast", "read only the quick collectors")
    .option("--full", "read everything")
    .option("--save", "also save the new state as a snapshot")
    .option("--all", "include background changes such as ports and editor variables")
    .option("-s, --short", "one line per change, no details")
    .option("--exit-code", "exit with 1 when something changed (for scripts and CI)")
    .action(async (options: StatusOptions, command: Command) => {
      await withContext(command, async (context) => {
        const lastMeta = context.store.latestSavedSnapshotMeta() ?? context.store.latestSnapshotMeta();
        if (!lastMeta) {
          throw new Error("Nothing saved yet. Run `evd init` first, then `evd status` later.");
        }
        const last = context.store.getSnapshot(lastMeta.id);
        // Read the machine the same way the last save did, so both sides cover the
        // same collectors. --fast and --full override it.
        const profile = pickProfile(options, last.profile);
        const { snapshot: now, durationMs } = await capture(context, {
          profile,
          trigger: options.save ? "manual" : "status",
          label: options.save ? "status" : undefined,
        });
        if (options.save) context.store.saveSnapshot(now, { durationMs });
        const comparison = compareSnapshots(last, now, { config: context.config, project: now.project });
        const changed = printStatus(context, last, now, comparison, options);
        if (options.exitCode && changed > 0) process.exitCode = 1;
      });
    });
}

/** Prints a status-style comparison. Returns how many relevant changes were found. */
export function printStatus(
  context: CliContext,
  before: Snapshot,
  after: Snapshot,
  comparison: Comparison,
  options: { all?: boolean; short?: boolean; title?: string } = {},
): number {
  const machine = options.all ? comparison.changes : machineChanges(comparison.changes);
  const session = options.all ? [] : sessionChanges(comparison.changes);
  const hidden = comparison.changes.filter((change) => change.volatile).length;

  if (context.json) {
    printJson({
      from: context.store.getSnapshotMeta(before.id) ?? { id: before.id },
      to: context.store.getSnapshotMeta(after.id) ?? { id: after.id, live: true },
      machine,
      terminal: session,
      hidden: options.all ? 0 : hidden,
      notCompared: comparison.notCompared,
      changes: comparison.changes,
    });
    return machine.length + session.length;
  }

  const { logger } = context;
  logger.raw(options.title ?? `Compared with ${describeSnapshot(context.store, before)}`);
  logger.blank();
  if (machine.length === 0) {
    logger.raw(`  ${pc.green("Nothing changed on the machine.")}`);
  } else {
    logger.raw(
      `  ${pc.bold(`${machine.length} change${machine.length === 1 ? "" : "s"} on the machine`)}  ${pc.dim(countByCategory(machine))}`,
    );
    if (options.short) printShort(context, machine);
    else printChangeLines(context, machine, 40);
  }
  if (session.length > 0) {
    logger.blank();
    const hosts =
      before.shell.host && after.shell.host && before.shell.host !== after.shell.host
        ? ` (${before.shell.host} then, ${after.shell.host} now)`
        : "";
    logger.raw(
      `  ${pc.bold(`${session.length} difference${session.length === 1 ? "" : "s"} in this terminal only`)}${pc.dim(hosts)}`,
    );
    if (options.short) printShort(context, session);
    else printChangeLines(context, session, 10);
  }
  printNotCompared(context, comparison.notCompared, true);
  if (hidden > 0 && !options.all) {
    logger.raw(
      pc.dim(`  ${hidden} background change${hidden === 1 ? "" : "s"} hidden. Use --all to see them.`),
    );
  }
  return machine.length + session.length;
}

function printShort(context: CliContext, changes: Change[]): void {
  for (const change of changes) {
    const mark =
      change.kind === "added" ? pc.green("A") : change.kind === "removed" ? pc.red("D") : pc.yellow("M");
    context.logger.raw(`  ${mark} ${change.label}`);
  }
}

function countByCategory(changes: Change[]): string {
  const counts = new Map<string, number>();
  for (const change of changes) counts.set(change.category, (counts.get(change.category) ?? 0) + 1);
  return [...counts.entries()].map(([category, count]) => `${category} ${count}`).join(", ");
}
