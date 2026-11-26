import type { Command } from "commander";
import pc from "picocolors";
import { capture } from "../cli/capture.js";
import type { CliContext } from "../cli/context.js";
import { withContext } from "../cli/context.js";
import { describeSnapshot } from "../cli/explain.js";
import { compareSnapshots } from "../core/diff.js";
import type { Category, Snapshot } from "../core/types.js";
import { printStatus } from "./status.js";

type DiffOptions = {
  category?: string;
  all?: boolean;
  search?: string;
  stat?: boolean;
  short?: boolean;
  exitCode?: boolean;
};

export function registerDiff(program: Command): void {
  program
    .command("diff")
    .description("Compare snapshots. No arguments: your last save against the machine right now")
    .argument("[from]", "snapshot to compare from: an ID, a label, last, good, latest, or prev")
    .argument("[to]", "snapshot to compare to (default: the machine right now)")
    .option("--category <list>", "only these categories, comma separated (packages,path,env,...)")
    .option("--search <text>", "only changes whose name or value contains this text")
    .option("--all", "include background changes")
    .option("--stat", "print counts per category only")
    .option("-s, --short", "one line per change")
    .option("--exit-code", "exit with 1 when there are differences")
    .addHelpText(
      "after",
      `
Examples:
  evd diff                 last save vs now
  evd diff good            your good tag vs now
  evd diff prev latest     the two newest snapshots
  evd diff SNAP-1A2B --stat`,
    )
    .action(
      async (from: string | undefined, to: string | undefined, options: DiffOptions, command: Command) => {
        await withContext(command, async (context) => {
          const before = context.store.getSnapshot(
            from ?? (context.store.latestSavedSnapshotMeta() ? "last" : "latest"),
          );
          const after = to ? context.store.getSnapshot(to) : await readNow(context, before);
          const comparison = compareSnapshots(before, after, {
            config: context.config,
            project: after.project ?? before.project,
          });
          let changes = comparison.changes;
          if (options.category) {
            const wanted = new Set(options.category.split(",").map((item) => item.trim().toLowerCase()));
            changes = changes.filter((change) => wanted.has(change.category));
          }
          if (options.search) {
            const needle = options.search.toLowerCase();
            changes = changes.filter((change) =>
              `${change.label} ${change.path} ${change.summary}`.toLowerCase().includes(needle),
            );
          }
          const filtered = { ...comparison, changes };
          const title = `${describeSnapshot(context.store, before)}  ->  ${to ? describeSnapshot(context.store, after) : "now"}`;

          if (options.stat && !context.json) {
            printStat(context, title, options.all ? changes : changes.filter((change) => !change.volatile));
            if (options.exitCode && changes.some((change) => !change.volatile)) process.exitCode = 1;
            return;
          }
          const count = printStatus(context, before, after, filtered, {
            all: options.all,
            short: options.short,
            title,
          });
          if (options.exitCode && count > 0) process.exitCode = 1;
        });
      },
    );
}

async function readNow(context: CliContext, reference: Snapshot): Promise<Snapshot> {
  const { snapshot } = await capture(context, { profile: reference.profile, trigger: "status" });
  return snapshot;
}

function printStat(
  context: CliContext,
  title: string,
  changes: Array<{ category: Category; kind: string }>,
): void {
  context.logger.raw(title);
  if (changes.length === 0) {
    context.logger.raw(`  ${pc.green("No differences.")}`);
    return;
  }
  const rows = new Map<string, { added: number; removed: number; changed: number }>();
  for (const change of changes) {
    const row = rows.get(change.category) ?? { added: 0, removed: 0, changed: 0 };
    if (change.kind === "added") row.added += 1;
    else if (change.kind === "removed") row.removed += 1;
    else row.changed += 1;
    rows.set(change.category, row);
  }
  for (const [category, row] of [...rows.entries()].sort()) {
    context.logger.raw(
      `  ${category.padEnd(10)} ${pc.green(`+${row.added}`)} ${pc.red(`-${row.removed}`)} ${pc.yellow(`~${row.changed}`)}`,
    );
  }
  context.logger.raw(pc.dim(`  ${changes.length} total`));
}
