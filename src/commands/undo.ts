import type { Command } from "commander";
import { printJson, withContext } from "../cli/context.js";
import {
  confirmWithWord,
  printApplyResult,
  printRollbackPlan,
  takeSafetySnapshot,
  writeScriptIfRequested,
} from "../cli/rollback.js";
import { RealEnvironmentAdapter } from "../core/adapters.js";
import { isDemoStore } from "../core/demo.js";
import { applyRollbackPlan, invertRollbackPlan, isUndoPlan, preflightPlan } from "../core/rollback.js";
import type { RollbackRecord } from "../core/types.js";

type UndoOptions = {
  yes?: boolean;
  script?: string;
  failFast?: boolean;
};

export function registerUndo(program: Command): void {
  program
    .command("undo")
    .description("Reverse a restore you applied earlier")
    .argument("[restore]", "restore ID or prefix (default: the last one applied)")
    .option("--yes", "skip the interactive confirmation")
    .option("--script <file>", "write the reverse steps to a script instead (.ps1 or .sh)")
    .option("--fail-fast", "stop at the first step that fails")
    .action(async (rollbackRef: string | undefined, options: UndoOptions, command: Command) => {
      await withContext(command, async (context) => {
        if (isDemoStore(context.home)) {
          throw new Error(
            "This is the demo store. Nothing from it was applied, so there is nothing to undo.",
          );
        }
        const original = resolveRollback(context.store, rollbackRef);
        const plan = invertRollbackPlan(original.plan);
        const scriptPath = writeScriptIfRequested(context, plan, options.script, "Undo script");

        if (!context.json) {
          context.logger.raw(
            `  ${context.logger.dim(`Undoing ${original.id} · original safety snapshot ${original.safetySnapshot ?? "none"}`)}`,
          );
          printRollbackPlan(context, plan, { title: `Undo plan · ${original.id}`, dryRun: false });
        }
        if (context.json && !options.yes) {
          throw new Error("--json with undo requires --yes so the prompt cannot corrupt JSON output.");
        }
        await confirmWithWord("undo", options.yes, "reverse this restore");
        const safety = await takeSafetySnapshot(context, `Before undo ${original.id}`);

        const record: RollbackRecord = {
          id: plan.id,
          createdAt: plan.createdAt,
          caseId: plan.caseId,
          runId: plan.runId,
          plan,
          status: "planned",
          safetySnapshot: safety.id,
          log: [],
        };
        const adapter = new RealEnvironmentAdapter(context.store);
        const preflightSpinner = context.logger.spinner("Checking undo preconditions");
        const conflicts = await preflightPlan(plan, adapter);
        if (conflicts.length === 0) preflightSpinner.succeed("Preconditions match");
        else preflightSpinner.stop();
        if (conflicts.length > 0) {
          record.status = "failed";
          record.log = conflicts.map((conflict) => ({
            actionId: conflict.actionId,
            status: "failed" as const,
            message: conflict.message,
            at: Date.now(),
          }));
          context.store.saveRollback(record);
          context.store.logEvent("rollback.undo_conflict", {
            rollback: record.id,
            original: original.id,
            conflicts: conflicts.map((conflict) => conflict.message),
          });
          if (context.json) {
            printJson({ original: original.id, plan, script: scriptPath, conflicts, record });
          } else {
            context.logger.header(`Undo preconditions changed · ${original.id}`);
            context.logger.raw("No actions were applied.");
            for (const conflict of conflicts) {
              context.logger.raw(`  ${context.logger.coral("✗")} ${conflict.message}`);
            }
          }
          process.exitCode = 1;
          return;
        }

        context.store.saveRollback(record);
        const applySpinner = context.logger.spinner("Applying undo actions");
        const result = await applyRollbackPlan(plan, adapter, {
          failFast: options.failFast,
          onProgress: (message) => applySpinner.update(message),
        });
        record.status = result.status;
        record.log = result.log;
        context.store.saveRollback(record);
        if (record.status === "applied") {
          context.store.saveRollback({ ...original, status: "undone" });
        }
        if (plan.caseId) context.store.setCaseRollback(plan.caseId, record.id);
        context.store.logEvent("rollback.undo", {
          rollback: record.id,
          original: original.id,
          status: record.status,
          safetySnapshot: safety.id,
        });
        applySpinner.succeed(record.status === "applied" ? "Undo applied" : "Undo completed with failures");

        if (context.json) {
          printJson({
            original: original.id,
            plan,
            script: scriptPath,
            conflicts: [],
            record,
          });
        } else {
          printApplyResult(context, record);
        }
        if (record.status === "failed") process.exitCode = 1;
      });
    });
}

function resolveRollback(store: import("../core/store.js").Store, ref: string | undefined): RollbackRecord {
  const record = ref
    ? store.getRollback(ref)
    : (store
        .listRollbacks(100)
        .find((candidate) => candidate.status === "applied" && !isUndoPlan(candidate.plan)) ?? null);
  if (!record) {
    throw new Error(ref ? `Restore not found: ${ref}` : "There is no applied restore to undo.");
  }
  if (record.status === "undone") {
    throw new Error(`Restore ${record.id} was already undone.`);
  }
  if (record.status !== "applied") {
    throw new Error(`Restore ${record.id} is ${record.status}. Only an applied restore can be undone.`);
  }
  return record;
}
