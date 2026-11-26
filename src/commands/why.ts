import type { Command } from "commander";
import pc from "picocolors";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { printExplanation } from "../cli/explain.js";
import { explainRun } from "../core/run.js";
import type { CaseRecord, RunRecord, Snapshot } from "../core/types.js";
import { formatDuration, formatRelativeTime, parseDuration, truncate } from "../core/util.js";

type WhyOptions = {
  run?: string;
  since?: string;
  all?: boolean;
  failOnFindings?: boolean;
};

export function registerWhy(program: Command): void {
  program
    .command("why")
    .description("Explain why a run failed: what changed and the strongest leads")
    .argument("[target...]", "case ID, run ID, or part of the command (default: the latest failure)")
    .option("--run <id>", "explain a specific run")
    .option("--since <ref>", "compare against this instead: good, last, a snapshot ID, or a duration like 2d")
    .option("--all", "include background changes")
    .option("--fail-on-findings", "exit with 1 when there are leads (for CI)")
    .action(async (target: string[] | undefined, options: WhyOptions, command: Command) => {
      await withContext(command, async (context) => {
        const { run, caseRecord } = resolveTarget(context, target ?? [], options);
        const referenceOverride = options.since ? resolveSince(context, options.since) : null;
        const explanation = explainRun(context.store, context.config, run, {
          includeVolatile: options.all === true,
          reference: referenceOverride,
        });
        const findings =
          caseRecord && !options.all && !options.since ? caseRecord.findings : explanation.findings;

        if (context.json) {
          printJson({
            case: caseRecord,
            run,
            reference: {
              snapshot: explanation.reference.id,
              source: explanation.referenceSource,
            },
            summary: caseRecord?.summary ?? summarize(explanation, findings.length),
            changes: explanation.changes,
            during: explanation.during,
            since: explanation.since,
            terminal: explanation.session,
            notCompared: explanation.notCompared,
            findings,
          });
        } else {
          printWhy(context, caseRecord, run, explanation, findings, options);
        }
        if (options.failOnFindings && findings.length > 0) {
          process.exitCode = 1;
        }
      });
    });
}

function resolveTarget(
  context: CliContext,
  target: string[],
  options: WhyOptions,
): { run: RunRecord; caseRecord: CaseRecord | null } {
  if (options.run) {
    const run = context.store.findRun(options.run);
    if (!run) throw new Error(`Run not found: ${options.run}`);
    return { run, caseRecord: context.store.caseForRun(run.id) };
  }
  const query = target.join(" ").trim();
  if (query) {
    const caseRecord = context.store.getCase(query);
    if (caseRecord) {
      const run = context.store.getRun(caseRecord.runId);
      if (!run) throw new Error(`Run for case ${caseRecord.id} is missing.`);
      return { run, caseRecord };
    }
    const run = context.store.findRun(query);
    if (run) return { run, caseRecord: context.store.caseForRun(run.id) };
    const needle = query.toLowerCase();
    const match = context.store
      .listRuns(200)
      .find((candidate) => candidate.command.toLowerCase().includes(needle));
    if (match) return { run: match, caseRecord: context.store.caseForRun(match.id) };
    throw new Error(`No case or run matched: ${query}`);
  }

  const openCase = context.store.openCases()[0];
  if (openCase) {
    const run = context.store.getRun(openCase.runId);
    if (!run) throw new Error(`Run for case ${openCase.id} is missing.`);
    return { run, caseRecord: openCase };
  }
  const runs = context.store.listRuns(50);
  const run = runs.find((candidate) => candidate.exitCode !== 0) ?? runs[0];
  if (!run) {
    throw new Error("No runs yet. Try `evd run -- npm test` first.");
  }
  return { run, caseRecord: context.store.caseForRun(run.id) };
}

function resolveSince(context: CliContext, input: string): Snapshot {
  const direct = context.store.findSnapshot(input);
  if (direct) return direct;
  let durationMs: number;
  try {
    durationMs = parseDuration(input);
  } catch {
    throw new Error(
      `No snapshot matches "${input}". Use good, last, a snapshot ID, or a duration such as 30m, 12h or 7d.`,
    );
  }
  const cutoff = Date.now() - durationMs;
  const snapshots = context.store.listSnapshots(500);
  if (snapshots.length === 0) throw new Error("No snapshots available for --since.");
  const candidate =
    snapshots.find((snapshot) => snapshot.createdAt <= cutoff) ?? snapshots[snapshots.length - 1];
  if (!candidate) throw new Error("No snapshots available for --since.");
  return context.store.getSnapshot(candidate.id);
}

function printWhy(
  context: CliContext,
  caseRecord: CaseRecord | null,
  run: RunRecord,
  explanation: ReturnType<typeof explainRun>,
  findings: ReturnType<typeof explainRun>["findings"],
  options: WhyOptions,
): void {
  const { logger } = context;
  const exit = run.exitCode === 0 ? pc.green("exit 0") : pc.red(`exit ${run.exitCode ?? "?"}`);
  logger.raw(`${pc.bold(caseRecord?.id ?? run.id)}  ${run.command}`);
  logger.raw(pc.dim(`  ${exit}, ${formatDuration(run.durationMs)}, ${formatRelativeTime(run.startedAt)}`));
  if (caseRecord?.status === "closed") logger.raw(pc.dim("  This case is closed."));

  printExplanation(context, { ...explanation, findings }, { leads: true, limit: 24, all: options.all });
  if (findings.length === 0 && explanation.nonVolatileChanges.length === 0) printNextChecks(context);

  const stderrTail = run.stderrTail?.trim();
  if (stderrTail) {
    logger.header("Last lines of stderr");
    for (const line of stderrTail.split(/\r?\n/).filter(Boolean).slice(-6)) {
      logger.raw(`  ${pc.dim(truncate(line, 200))}`);
    }
  }

  if (caseRecord) {
    logger.blank();
    logger.raw(
      pc.dim(
        `  Next: ${logger.cyan(`evd report --case ${caseRecord.id}`)} to share it, ${logger.cyan(`evd restore --case ${caseRecord.id}`)} to see how to undo it.`,
      ),
    );
  }
}

function summarize(explanation: ReturnType<typeof explainRun>, findingCount: number): string {
  if (findingCount > 0) {
    return `${findingCount} lead${findingCount === 1 ? "" : "s"} from ${explanation.nonVolatileChanges.length} changes.`;
  }
  if (explanation.nonVolatileChanges.length === 0) return "Nothing on the machine changed.";
  return "Only background changes were found.";
}

function printNextChecks(context: CliContext): void {
  context.logger.blank();
  context.logger.raw(
    pc.dim("  The machine looks the same, so the cause is probably elsewhere. Worth checking:"),
  );
  context.logger.raw(pc.dim("    git status and git diff"));
  context.logger.raw(pc.dim("    the project's lockfile and node_modules"));
  context.logger.raw(pc.dim("    network access, remote services and expired credentials"));
}
