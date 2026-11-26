import type { Command } from "commander";
import { printJson, withContext } from "../cli/context.js";
import { printSnapshotSummary, printWarnings, snapshotCounts } from "../cli/format.js";
import { createSnapshot } from "../core/snapshot.js";
import { formatDuration } from "../core/util.js";

type InitOptions = {
  label?: string;
  fast?: boolean;
  baseline: boolean;
};

export function registerInit(program: Command): void {
  program
    .command("init")
    .description("Create the store, save the first snapshot and tag it good")
    .option("-m, --label <label>", "label for the first snapshot")
    .option("--fast", "skip the slow collectors")
    .option("--no-baseline", "do not tag the first snapshot as good")
    .action(async (options: InitOptions, command: Command) => {
      await withContext(command, async (context) => {
        const profile = options.fast ? "fast" : context.config.profile;
        const spinner = context.logger.spinner(`Reading this machine (${profile})`);
        const started = Date.now();
        try {
          const snapshot = await createSnapshot({
            store: context.store,
            config: context.config,
            cwd: process.cwd(),
            profile,
            trigger: "manual",
            label: options.label ?? "First snapshot",
            onProgress: (message) => spinner.update(message),
          });
          const durationMs = Date.now() - started;
          const meta = context.store.saveSnapshot(snapshot, { durationMs });
          if (options.baseline) {
            context.store.setBaseline(snapshot.id, options.label ?? "First snapshot");
          }
          context.store.logEvent("init", {
            snapshotId: snapshot.id,
            baseline: options.baseline,
            durationMs,
          });
          spinner.succeed(`Store ready at ${context.home} (${formatDuration(durationMs)})`);
          if (context.json) {
            printJson({
              store: context.home,
              snapshot: meta,
              baseline: options.baseline ? context.store.getActiveBaseline() : null,
              counts: snapshotCounts(snapshot),
              durationMs,
            });
            return;
          }
          printSnapshotSummary(context, snapshot, meta, {
            storePath: context.home,
            durationMs,
          });
          printWarnings(context, snapshot.warnings);
          context.logger.blank();
          context.logger.raw("Next:");
          context.logger.raw(
            `  ${context.logger.cyan("evd run -- npm test")}   run something and record what changes around it`,
          );
          context.logger.raw(
            `  ${context.logger.cyan("evd status")}            later, see what changed since this snapshot`,
          );
        } catch (error) {
          spinner.fail("Snapshot failed");
          throw error;
        }
      });
    });
}
