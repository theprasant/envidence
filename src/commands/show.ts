import type { Command } from "commander";
import pc from "picocolors";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { printExplanation } from "../cli/explain.js";
import { printSnapshotSummary, snapshotCounts } from "../cli/format.js";
import { coverageOf, sourceLabel } from "../core/facts.js";
import { explainRun } from "../core/run.js";
import type { CaseRecord, RunRecord } from "../core/types.js";
import { formatDuration, formatRelativeTime, truncate } from "../core/util.js";

export function registerShow(program: Command): void {
  program
    .command("show")
    .description("Show a case, run or snapshot by ID (like git show)")
    .argument("[id]", "CASE-..., RUN-..., SNAP-..., a prefix, or good/last/latest (default: latest case)")
    .option("--all", "include background changes")
    .action(async (ref: string | undefined, options: { all?: boolean }, command: Command) => {
      await withContext(command, async (context) => {
        const target = ref?.trim();
        if (!target) {
          const latest = context.store.listCases(1)[0];
          if (latest) return showCase(context, latest, options);
          return showSnapshot(context, "latest");
        }
        const caseRecord = context.store.getCase(target);
        if (caseRecord) return showCase(context, caseRecord, options);
        const run = context.store.findRun(target);
        if (run) return showRun(context, run, context.store.caseForRun(run.id), options);
        return showSnapshot(context, target);
      });
    });
}

export function showCase(context: CliContext, caseRecord: CaseRecord, options: { all?: boolean } = {}): void {
  const run = context.store.getRun(caseRecord.runId);
  if (!run) throw new Error(`The run for ${caseRecord.id} is missing from the store.`);
  showRun(context, run, caseRecord, options);
}

function showRun(
  context: CliContext,
  run: RunRecord,
  caseRecord: CaseRecord | null,
  options: { all?: boolean },
): void {
  const explanation = run.postSnapshot ? explainRun(context.store, context.config, run) : null;
  const findings = caseRecord?.findings.length ? caseRecord.findings : (explanation?.findings ?? []);
  if (context.json) {
    printJson({
      case: caseRecord,
      run,
      reference: explanation
        ? { snapshot: explanation.reference.id, source: explanation.referenceSource }
        : null,
      during: explanation?.during ?? [],
      since: explanation?.since ?? [],
      terminal: explanation?.session ?? [],
      notCompared: explanation?.notCompared ?? [],
      changes: explanation?.changes ?? [],
      findings,
    });
    return;
  }
  const { logger } = context;
  if (caseRecord) {
    logger.raw(
      `${pc.bold(caseRecord.id)}  ${caseRecord.status === "open" ? pc.yellow("open") : pc.dim("closed")}  ${pc.dim(formatRelativeTime(caseRecord.createdAt))}`,
    );
  }
  logger.raw(`${pc.bold(run.id)}  ${run.command}`);
  logger.raw(
    pc.dim(
      `  ${run.exitCode === 0 ? "exit 0" : `exit ${run.exitCode ?? "?"}`}, ${formatDuration(run.durationMs)}, ${formatRelativeTime(run.startedAt)}, in ${run.cwd}`,
    ),
  );
  if (!explanation) {
    logger.info("This run has no after-snapshot, so there is nothing to compare.");
    return;
  }
  printExplanation(
    context,
    { ...explanation, findings },
    { leads: run.exitCode !== 0, limit: 24, all: options.all },
  );
  const stderrTail = run.stderrTail?.trim();
  if (stderrTail) {
    logger.header("Last lines of stderr");
    for (const line of stderrTail.split(/\r?\n/).filter(Boolean).slice(-8)) {
      logger.raw(`  ${pc.dim(truncate(line, 200))}`);
    }
  }
  if (caseRecord) {
    logger.blank();
    logger.raw(
      pc.dim(
        `  ${logger.cyan(`evd report --case ${caseRecord.id}`)} writes a shareable HTML file. ${logger.cyan(`evd restore --case ${caseRecord.id}`)} shows how to undo the changes.`,
      ),
    );
  }
}

function showSnapshot(context: CliContext, ref: string): void {
  const snapshot = context.store.getSnapshot(ref);
  const meta = context.store.getSnapshotMeta(snapshot.id);
  if (!meta) throw new Error(`Snapshot not found: ${ref}`);
  const coverage = coverageOf(snapshot);
  if (context.json) {
    printJson({ snapshot: meta, counts: snapshotCounts(snapshot), coverage, shell: snapshot.shell });
    return;
  }
  printSnapshotSummary(context, snapshot, meta);
  if (snapshot.shell.host) context.logger.raw(`  ${pc.dim("Terminal")}  ${snapshot.shell.host}`);
  const missing = Object.entries(coverage)
    .filter(([, state]) => state !== "ok")
    .map(([source, state]) => `${sourceLabel(source)} (${state})`);
  if (missing.length > 0) {
    context.logger.raw(`  ${pc.dim("Not read")}  ${missing.join(", ")}`);
  }
}
