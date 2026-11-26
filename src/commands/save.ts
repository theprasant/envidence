import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { capture, pickProfile } from "../cli/capture.js";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { printSnapshotSummary, printWarnings, snapshotCounts } from "../cli/format.js";
import { compareSnapshots } from "../core/diff.js";
import { machineChanges } from "../core/run.js";
import { formatDuration, pathKey } from "../core/util.js";

type SaveOptions = {
  message?: string;
  label?: string;
  fast?: boolean;
  full?: boolean;
  profile?: string;
  pin?: boolean;
  auto?: boolean;
};

const AUTO_INTERVAL_MS = 60 * 60 * 1000;

export function registerSave(program: Command): void {
  program
    .command("save")
    .alias("snap")
    .description("Save a snapshot of this machine (like git commit)")
    .option("-m, --message <label>", 'a short label, for example "before node upgrade"')
    .option("--label <label>", "same as -m")
    .option("--fast", "skip the slow collectors (services, tasks, VS Code extensions)")
    .option("--full", "collect everything")
    .option("--profile <profile>", "fast or full")
    .option("--pin", "never delete this snapshot during gc")
    .option("--auto", "used by the shell hook: save only if something changed, at most once an hour")
    .action(async (options: SaveOptions, command: Command) => {
      await withContext(command, async (context) => {
        if (options.auto) {
          await autoSave(context);
          return;
        }
        const profile = pickProfile(options, context.config.profile);
        const label = options.message ?? options.label;
        const { snapshot, durationMs } = await capture(context, {
          profile,
          trigger: "manual",
          label,
          verb: "Saving",
        });
        const meta = context.store.saveSnapshot(snapshot, { durationMs, pinned: options.pin });
        context.store.logEvent("save", { snapshotId: snapshot.id, profile, durationMs });
        if (context.json) {
          printJson({ store: context.home, snapshot: meta, counts: snapshotCounts(snapshot), durationMs });
          return;
        }
        printSnapshotSummary(context, snapshot, meta, { durationMs });
        printWarnings(context, snapshot.warnings);
        context.logger.blank();
        context.logger.raw(
          pc.dim(`  Later, ${context.logger.cyan("evd status")} shows what changed since this save.`),
        );
      });
    });
}

/**
 * Called from the shell hook when you cd into a project. It stays quiet, waits an hour
 * between saves for the same folder, and only keeps the snapshot if something on the
 * machine is different from your last save.
 */
async function autoSave(context: CliContext): Promise<void> {
  const statePath = path.join(context.home, "auto-save.json");
  const state = readState(statePath);
  const key = pathKey(process.cwd());
  const last = state[key] ?? 0;
  if (Date.now() - last < AUTO_INTERVAL_MS) return;
  state[key] = Date.now();
  writeFileSync(statePath, JSON.stringify(state, null, 2));

  const { snapshot, durationMs } = await capture(context, {
    profile: "fast",
    trigger: "auto",
    label: "auto",
  });
  const previousMeta = context.store.latestSavedSnapshotMeta();
  if (previousMeta) {
    const previous = context.store.getSnapshot(previousMeta.id);
    const comparison = compareSnapshots(previous, snapshot, { config: context.config });
    if (machineChanges(comparison.changes).length === 0) return;
  }
  context.store.saveSnapshot(snapshot, { durationMs });
  context.store.logEvent("save.auto", { snapshotId: snapshot.id, cwd: process.cwd(), durationMs });
  if (context.json) printJson({ saved: snapshot.id, durationMs: formatDuration(durationMs) });
}

function readState(file: string): Record<string, number> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}
