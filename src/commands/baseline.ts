import type { Command } from "commander";
import pc from "picocolors";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { diffSnapshots } from "../core/diff.js";
import type { BaselineRecord } from "../core/types.js";
import { formatRelativeTime, formatTimestamp } from "../core/util.js";

type BaselineOptions = {
  label?: string;
};

export function registerBaseline(program: Command): void {
  const baseline = program.command("baseline", { hidden: true }).description("Older name for evd tag");

  baseline
    .command("set")
    .description("Mark a snapshot as the active baseline")
    .argument("[snapshot]", "snapshot ID, prefix, label, or latest", "latest")
    .option("--label <label>", "baseline label")
    .action(async (snapshotRef: string, options: BaselineOptions, command: Command) => {
      await withContext(command, async (context) => {
        const snapshot = context.store.getSnapshot(snapshotRef);
        const record = context.store.setBaseline(snapshot.id, options.label ?? "Known good");
        context.store.logEvent("baseline.set", { baseline: record.id, snapshot: snapshot.id });
        if (context.json) {
          printJson({ baseline: record, snapshot: context.store.getSnapshotMeta(snapshot.id) });
          return;
        }
        context.logger.success(
          `Baseline ${pc.bold(record.id)} set to ${pc.bold(snapshot.id)} (${formatRelativeTime(record.createdAt)})`,
        );
      });
    });

  baseline
    .command("accept")
    .description("Accept the current machine state as the baseline")
    .argument("[snapshot]", "snapshot ID, prefix, label, or latest", "latest")
    .option("--label <label>", "baseline label")
    .action(async (snapshotRef: string, options: BaselineOptions, command: Command) => {
      await withContext(command, async (context) => {
        const snapshot = context.store.getSnapshot(snapshotRef);
        const record = context.store.setBaseline(snapshot.id, options.label ?? "Accepted current state");
        context.store.logEvent("baseline.accept", { baseline: record.id, snapshot: snapshot.id });
        if (context.json) {
          printJson({ baseline: record, snapshot: context.store.getSnapshotMeta(snapshot.id) });
          return;
        }
        context.logger.success(`Accepted ${snapshot.id} as the active baseline.`);
      });
    });

  baseline
    .command("show")
    .description("Show the active baseline and its current drift")
    .action(async (_options: unknown, command: Command) => {
      await withContext(command, async (context) => {
        const active = context.store.getActiveBaseline();
        if (!active) {
          if (context.json) {
            printJson({ baseline: null });
            return;
          }
          context.logger.info("Nothing is tagged good yet. Run `evd tag good` to tag your latest snapshot.");
          return;
        }
        const baselineSnapshot = context.store.getSnapshot(active.snapshotId);
        const latestMeta = context.store.latestSnapshotMeta();
        let drift = 0;
        let driftChanges: ReturnType<typeof diffSnapshots> = [];
        if (latestMeta && latestMeta.id !== baselineSnapshot.id) {
          const latest = context.store.getSnapshot(latestMeta.id);
          driftChanges = diffSnapshots(baselineSnapshot, latest, {
            config: context.config,
            project: latest.project,
          });
          drift = driftChanges.filter((change) => !change.volatile).length;
        }
        if (context.json) {
          printJson({
            baseline: active,
            snapshot: context.store.getSnapshotMeta(active.snapshotId),
            latest: latestMeta,
            drift,
            changes: driftChanges,
          });
          return;
        }
        context.logger.raw(`${pc.bold(active.id)}  ${active.label}`);
        context.logger.raw(`  Snapshot   ${active.snapshotId}`);
        context.logger.raw(
          `  Set        ${formatTimestamp(active.createdAt)} (${formatRelativeTime(active.createdAt)})`,
        );
        context.logger.raw(`  Latest     ${latestMeta?.id ?? "none"}`);
        context.logger.raw(`  Drift      ${drift} non-volatile change${drift === 1 ? "" : "s"}`);
      });
    });

  baseline
    .command("list")
    .description("List baselines")
    .option("--json", "JSON output")
    .action(async (options: { json?: boolean }, command: Command) => {
      await withContext(command, async (context) => {
        const baselines = context.store.listBaselines(50);
        if (context.json || options.json) {
          printJson({ baselines });
          return;
        }
        if (baselines.length === 0) {
          context.logger.info("No baselines yet.");
          return;
        }
        for (const item of baselines) {
          printBaselineLine(context, item);
        }
      });
    });
}

function printBaselineLine(context: CliContext, item: BaselineRecord): void {
  context.logger.raw(
    `${item.active ? pc.green("●") : pc.dim("○")} ${pc.bold(item.id)}  ${item.snapshotId}  ${formatRelativeTime(item.createdAt)}  ${item.label}`,
  );
}

/**
 * `evd tag good [snapshot]` marks a snapshot as the known-good state, like a git tag.
 * `evd tag` with no arguments shows the current one.
 */
export function registerTag(program: Command): void {
  program
    .command("tag")
    .description("Mark a snapshot as known good, or show the current good tag")
    .argument("[name]", 'only "good" is supported for now')
    .argument("[snapshot]", "snapshot to tag (default: your last save)")
    .option("-m, --message <label>", 'a note, for example "tests pass on node 24"')
    .option("--list", "list every snapshot that was ever tagged good")
    .action(
      async (
        name: string | undefined,
        snapshotRef: string | undefined,
        options: { message?: string; list?: boolean },
        command: Command,
      ) => {
        await withContext(command, async (context) => {
          if (options.list) {
            const baselines = context.store.listBaselines(50);
            if (context.json) return printJson({ baselines });
            if (baselines.length === 0) return context.logger.info("Nothing is tagged good yet.");
            for (const item of baselines) printBaselineLine(context, item);
            return;
          }
          if (!name) {
            const active = context.store.getActiveBaseline();
            if (context.json) return printJson({ good: active });
            if (!active) {
              context.logger.info("Nothing is tagged good yet. Run `evd tag good` when things work.");
              return;
            }
            context.logger.raw(
              `good -> ${pc.bold(active.snapshotId)}  ${active.label}  ${pc.dim(formatRelativeTime(active.createdAt))}`,
            );
            context.logger.raw(
              pc.dim(`  ${context.logger.cyan("evd diff good")} shows what changed since then.`),
            );
            return;
          }
          if (name !== "good") {
            throw new Error(`Only "good" can be tagged right now. Try: evd tag good ${name}`);
          }
          const snapshot = context.store.getSnapshot(
            snapshotRef ?? (context.store.latestSavedSnapshotMeta() ? "last" : "latest"),
          );
          const record = context.store.setBaseline(
            snapshot.id,
            options.message ?? snapshot.label ?? "Known good",
          );
          context.store.logEvent("baseline.set", { baseline: record.id, snapshot: snapshot.id });
          if (context.json) return printJson({ good: record });
          context.logger.success(`Tagged ${pc.bold(snapshot.id)} as good.`);
        });
      },
    );
}
