import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import pc from "picocolors";
import { canApplyAutomatically, generateRollbackScript } from "../core/rollback.js";
import { createSnapshot } from "../core/snapshot.js";
import type { RollbackAction, RollbackPlan, RollbackRecord, Snapshot } from "../core/types.js";
import { formatDuration, truncate } from "../core/util.js";
import type { CliContext } from "./context.js";

export async function confirmWithWord(word: string, yes: boolean | undefined, action: string): Promise<void> {
  if (yes) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      `Refusing to ${action} without --yes in a non-interactive terminal. Review the plan, then rerun with --yes.`,
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `${pc.yellow("?")} Type ${pc.bold(word)} to ${action}, or anything else to abort: `,
    );
    if (answer.trim().toLowerCase() !== word) {
      throw new Error("Aborted. No changes were made.");
    }
  } finally {
    rl.close();
  }
}

export async function takeSafetySnapshot(context: CliContext, label: string): Promise<Snapshot> {
  const spinner = context.logger.spinner("Saving a safety snapshot before changing anything");
  const started = Date.now();
  try {
    const snapshot = await createSnapshot({
      store: context.store,
      config: context.config,
      cwd: process.cwd(),
      profile: "full",
      trigger: "pre_rollback",
      label,
      onProgress: (message) => spinner.update(message),
    });
    const duration = Date.now() - started;
    context.store.saveSnapshot(snapshot, { durationMs: duration, pinned: true });
    spinner.succeed(`Safety snapshot ${snapshot.id} (${formatDuration(duration)})`);
    return snapshot;
  } catch (error) {
    spinner.fail("Could not save a safety snapshot, so nothing was changed");
    throw error;
  }
}

export function writeScriptIfRequested(
  context: CliContext,
  plan: RollbackPlan,
  target: string | undefined,
  label = "Restore script",
): string | null {
  if (!target) return null;
  const file = path.resolve(target);
  mkdirSync(path.dirname(file), { recursive: true });
  // The file name decides the format: .ps1 is PowerShell, .sh is bash, anything
  // else follows the current OS.
  const ext = path.extname(file).toLowerCase();
  const platform = ext === ".ps1" ? "powershell" : ext === ".sh" ? "bash" : undefined;
  writeFileSync(file, generateRollbackScript(plan, context.store, platform), "utf8");
  if (!context.json) {
    context.logger.success(`${label} written to ${file}`);
  }
  return file;
}

export function printRollbackPlan(
  context: CliContext,
  plan: RollbackPlan,
  options: { title?: string; dryRun?: boolean } = {},
): void {
  context.logger.header(options.title ?? `Restore plan ${plan.id}`);
  context.logger.raw(
    `  ${pc.dim("Back to")}  ${plan.targetSnapshot ?? "none"}  ${pc.dim(`(now: ${plan.currentSnapshot ?? "none"})`)}`,
  );
  if (plan.caseId) context.logger.raw(`  ${pc.dim("Case")}     ${plan.caseId}`);
  if (plan.runId) context.logger.raw(`  ${pc.dim("Run")}      ${plan.runId}`);
  const automatic = plan.actions.filter((action) => canApplyAutomatically(action).ok);
  const scriptOnly = plan.actions.filter((action) => !canApplyAutomatically(action).ok);
  context.logger.raw(
    `  ${pc.dim("Steps")}    ${automatic.length} Envidence can apply, ${scriptOnly.length} script only, ${plan.manual.length} by hand`,
  );

  const groups: Array<[string, RollbackAction[]]> = [
    ["Envidence can apply these (user settings only)", automatic],
    ["Script only: review and run these yourself", scriptOnly],
  ];
  for (const [heading, list] of groups) {
    if (list.length === 0) continue;
    context.logger.header(heading);
    for (const action of list) {
      const flags = [
        action.requiresAdmin ? pc.yellow("needs admin") : "",
        action.reversible ? "" : pc.red("cannot be undone"),
      ]
        .filter(Boolean)
        .join(", ");
      context.logger.raw(
        `  ${pc.bold(action.id)}  ${pc.cyan(action.category)}  ${action.title}${flags ? `  ${pc.dim(`[${flags}]`)}` : ""}`,
      );
      context.logger.raw(`      ${pc.dim("now")}    ${formatActionValue(action, "from")}`);
      context.logger.raw(`      ${pc.dim("back to")} ${formatActionValue(action, "to")}`);
    }
  }
  if (plan.actions.length === 0) {
    context.logger.info("Nothing here can be undone automatically.");
  }

  if (plan.manual.length > 0) {
    context.logger.header("By hand");
    for (const step of plan.manual) {
      context.logger.raw(`  - ${step}`);
    }
  }
  if (plan.warnings.length > 0) {
    context.logger.header("Warnings");
    for (const warning of plan.warnings) {
      context.logger.raw(`  ${pc.yellow("!")} ${warning}`);
    }
  }
  if (options.dryRun) {
    context.logger.blank();
    context.logger.raw(
      pc.dim(
        "Nothing was changed. Add --script restore.ps1 to save every step as a script, or --apply to let Envidence do its part.",
      ),
    );
  }
}

export function printApplyResult(context: CliContext, record: RollbackRecord): void {
  const what = record.plan.undoOf ? `Undo of ${record.plan.undoOf}` : `Restore ${record.id}`;
  const title = record.status === "applied" ? `${what} applied` : `${what} failed`;
  context.logger.header(title);
  if (record.safetySnapshot) {
    context.logger.raw(`  ${pc.dim("Safety")} ${record.safetySnapshot}`);
  }
  for (const entry of record.log) {
    const icon =
      entry.status === "ok"
        ? pc.green("ok")
        : entry.status === "failed"
          ? pc.red("failed")
          : pc.dim("skipped");
    const duration = entry.durationMs === undefined ? "" : ` ${pc.dim(formatDuration(entry.durationMs))}`;
    context.logger.raw(`  ${icon} ${entry.message}${duration}`);
  }
  if (record.status === "applied" && !record.plan.undoOf) {
    context.logger.blank();
    context.logger.raw(`  ${pc.dim("To reverse it:")} ${context.logger.cyan(`evd undo ${record.id}`)}`);
  } else if (record.status === "applied") {
    context.logger.blank();
    context.logger.raw(`  ${pc.dim(`${record.plan.undoOf} is marked as undone.`)}`);
  } else {
    context.logger.blank();
    context.logger.raw(
      pc.yellow("Some steps failed. Check the output above. The safety snapshot has the state from before."),
    );
  }
}

function formatActionValue(action: RollbackAction, key: "from" | "to"): string {
  const value = action.payload[key];
  if (value === undefined || value === null) return pc.dim("(unset)");
  if (Array.isArray(value)) {
    if (value.length <= 4) return truncate(value.map(String).join(" ; "), 180);
    return `${value.length} entries: ${truncate(String(value[0]), 70)} ... ${truncate(String(value[value.length - 1]), 70)}`;
  }
  if (typeof value === "object") {
    return truncate(JSON.stringify(value), 180);
  }
  return truncate(String(value), 180);
}
