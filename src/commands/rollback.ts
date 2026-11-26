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
import { applyRollbackPlan, buildRollbackPlan, parseOnly, preflightPlan } from "../core/rollback.js";
import type { RollbackRecord } from "../core/types.js";

type RollbackOptions = {
  case?: string;
  run?: string;
  to?: string;
  change?: string;
  only?: string;
  dryRun?: boolean;
  apply?: boolean;
  yes?: boolean;
  script?: string;
  failFast?: boolean;
};

export function registerRollback(program: Command): void {
  program
    .command("restore")
    .alias("rollback")
    .description("Plan how to put the machine back (only a plan unless you pass --apply)")
    .option("--case <id>", "go back to what the machine was like before this failure")
    .option("--run <id>", "go back to the reference of this run")
    .option("--to <snapshot>", "go back to a specific snapshot")
    .option("--change <signature>", "undo one change only (its signature from --json output)")
    .option("--only <categories>", "only these categories, comma separated (path,env,packages,...)")
    .option("--dry-run", "print the plan and change nothing (the default)")
    .option("--apply", "do the steps that only touch your own user settings")
    .option("--yes", "skip the interactive confirmation")
    .option("--script <file>", "write every step to a script for you to review (.ps1 or .sh)")
    .option("--fail-fast", "stop at the first step that fails")
    .action(async (options: RollbackOptions, command: Command) => {
      if (options.dryRun && options.apply) {
        throw new Error("Use either --dry-run or --apply, not both.");
      }
      await withContext(command, async (context) => {
        const plan = buildRollbackPlan(context.store, context.config, {
          caseRef: options.case,
          runRef: options.run,
          toRef: options.to,
          changeSignature: options.change,
          only: parseOnly(options.only),
        });
        const scriptPath = writeScriptIfRequested(context, plan, options.script);
        const apply = options.apply === true;

        if (!apply) {
          if (context.json) {
            printJson({ plan, script: scriptPath });
          } else {
            printRollbackPlan(context, plan, { dryRun: true });
          }
          return;
        }

        if (isDemoStore(context.home)) {
          throw new Error(
            "This is the demo store. Its plan describes made-up data, so it cannot be applied here.",
          );
        }
        if (context.json && !options.yes) {
          throw new Error("--json with --apply requires --yes so the prompt cannot corrupt JSON output.");
        }
        if (!context.json) {
          printRollbackPlan(context, plan, { dryRun: false });
        }
        await confirmWithWord("restore", options.yes, "apply these steps");
        const safety = await takeSafetySnapshot(context, `Before restore ${plan.id}`);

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
        const preflightSpinner = context.logger.spinner("Checking rollback preconditions");
        let conflicts: Awaited<ReturnType<typeof preflightPlan>>;
        try {
          conflicts = await preflightPlan(plan, adapter);
          if (conflicts.length === 0) preflightSpinner.succeed("Preconditions match");
          else preflightSpinner.stop();
        } catch (error) {
          preflightSpinner.fail("Precondition check failed");
          throw error;
        }
        if (conflicts.length > 0) {
          record.status = "failed";
          record.log = conflicts.map((conflict) => ({
            actionId: conflict.actionId,
            status: "failed" as const,
            message: conflict.message,
            at: Date.now(),
          }));
          context.store.saveRollback(record);
          if (plan.caseId) context.store.setCaseRollback(plan.caseId, record.id);
          context.store.logEvent("rollback.preflight_conflict", {
            rollback: record.id,
            conflicts: conflicts.map((conflict) => conflict.message),
          });
          if (context.json) {
            printJson({ plan, script: scriptPath, conflicts, record });
          } else {
            context.logger.header(`Preconditions changed · ${plan.id}`);
            context.logger.raw("The machine no longer matches the recorded state. No actions were applied.");
            for (const conflict of conflicts) {
              context.logger.raw(`  ${context.logger.coral("✗")} ${conflict.message}`);
            }
          }
          process.exitCode = 1;
          return;
        }

        context.store.saveRollback(record);
        const applySpinner = context.logger.spinner("Applying rollback actions");
        const result = await applyRollbackPlan(plan, adapter, {
          failFast: options.failFast,
          onProgress: (message) => applySpinner.update(message),
        });
        record.status = result.status;
        record.log = result.log;
        context.store.saveRollback(record);
        if (plan.caseId) context.store.setCaseRollback(plan.caseId, record.id);
        context.store.logEvent("rollback.apply", {
          rollback: record.id,
          caseId: plan.caseId,
          status: record.status,
          safetySnapshot: safety.id,
          failedActions: result.log.filter((entry) => entry.status === "failed").length,
        });
        applySpinner.succeed(
          result.status === "applied" ? "Restore applied" : "Restore finished with failures",
        );

        if (context.json) {
          printJson({ plan, script: scriptPath, conflicts: [], record });
        } else {
          printApplyResult(context, record);
        }
        if (record.status === "failed") process.exitCode = 1;
      });
    });
}
