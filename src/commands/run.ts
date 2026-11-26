import type { Command } from "commander";
import pc from "picocolors";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { printExplanation } from "../cli/explain.js";
import { invalidateToolVersionCache } from "../collectors/tools.js";
import { runInteractive } from "../core/child.js";
import { redactText } from "../core/redact.js";
import { commandSignature, commandToString, explainRun, openCaseForRun, tailText } from "../core/run.js";
import { createSnapshot } from "../core/snapshot.js";
import type { CaseRecord, RunRecord, Snapshot } from "../core/types.js";
import { formatDuration, formatRelativeTime, runId, truncate } from "../core/util.js";

type WatchOptions = {
  label?: string;
  full?: boolean;
  why: boolean;
  captureOutput?: boolean;
  timeout: string;
};

export function registerRun(program: Command): void {
  program
    .command("run")
    .alias("watch")
    .description("Run a command and record what changed on the machine around it")
    .argument("[command...]", "command and arguments; put -- before the command")
    .option("--label <text>", "label this run")
    .option("--full", "collect everything before and after (slower)")
    .option("--no-why", "record the run but skip the leads and do not open a case")
    .option("--capture-output", "keep more of the command's output (up to 256 KB)")
    .option("--timeout <s>", "stop the command after N seconds (0 means never)", "0")
    .addHelpText(
      "after",
      `
Examples:
  evd run -- npm test
  evd run --full -- npm run build
  evd run --timeout 300 -- npm run e2e`,
    )
    .allowUnknownOption(true)
    .action(async (rawArgs: string[] | undefined, options: WatchOptions, command: Command) => {
      let exitCode = 0;
      await withContext(command, async (context) => {
        const args = normalizeArgs(rawArgs ?? []);
        if (args.length === 0) {
          throw new Error("Usage: evd run [options] -- <command...>");
        }
        const commandText = redactText(commandToString(args));
        const profile = options.full ? "full" : "fast";
        const baseLabel = truncate(options.label ?? `run: ${commandText}`, 90);

        const preSpinner = context.logger.spinner(`Reading the machine before the command (${profile})`);
        const preStarted = Date.now();
        let pre: Snapshot;
        try {
          pre = await createSnapshot({
            store: context.store,
            config: context.config,
            cwd: process.cwd(),
            profile,
            trigger: "watch",
            label: `${baseLabel} (before)`,
            onProgress: (message) => preSpinner.update(message),
          });
          const preDuration = Date.now() - preStarted;
          context.store.saveSnapshot(pre, { durationMs: preDuration });
          preSpinner.succeed(`Before: ${pre.id} (${formatDuration(preDuration)})`);
        } catch (error) {
          preSpinner.fail("Could not read the machine before the command");
          throw error;
        }

        const projectId = pre.project?.id ?? null;
        const signature = commandSignature(commandText, process.cwd());
        const cutoff = preStarted - 1;
        const reference = context.store.findReference(projectId, signature, cutoff);
        const startedAt = Date.now();
        const run: RunRecord = {
          id: runId(),
          command: commandText,
          commandSignature: signature,
          cwd: process.cwd(),
          projectId,
          preSnapshot: pre.id,
          postSnapshot: null,
          exitCode: null,
          signal: null,
          startedAt,
          durationMs: 0,
          stderrTail: null,
          stdoutTail: null,
          referenceSnapshot: reference.snapshotId,
          changeSignatures: [],
        };
        context.store.saveRun(run);

        if (!context.json) {
          context.logger.step(`Running ${pc.bold(commandText)}`);
        }
        const keep = options.captureOutput ? 256 * 1024 : 8 * 1024;
        const child = await runInteractive(args[0] as string, args.slice(1), {
          cwd: process.cwd(),
          env: process.env,
          timeoutMs: Math.max(0, Number.parseInt(options.timeout, 10) || 0) * 1000,
          captureLimit: options.captureOutput ? 256 * 1024 : 24 * 1024,
          onStdout: (chunk) => {
            if (context.json) process.stderr.write(chunk);
            else process.stdout.write(chunk);
          },
          onStderr: (chunk) => process.stderr.write(chunk),
        });

        const failed = child.code !== 0 || Boolean(child.error) || child.timedOut;
        const effectiveCode = child.timedOut
          ? 124
          : child.interrupted
            ? 130
            : child.code === null
              ? 1
              : child.code;
        exitCode = child.interrupted ? 130 : effectiveCode;

        if (!context.json) {
          const detail = child.error
            ? child.error
            : child.timedOut
              ? "timed out"
              : child.signal
                ? `signal ${child.signal}`
                : `exit ${child.code ?? "?"}`;
          const line = `${failed ? pc.red("x") : pc.green("ok")} Command finished in ${formatDuration(child.durationMs)}, ${detail}`;
          process.stdout.write(`${line}\n`);
        }

        if (shouldRefreshToolVersions(commandText)) invalidateToolVersionCache();

        const postSpinner = context.logger.spinner(`Reading the machine after the command (${profile})`);
        const postStarted = Date.now();
        let post: Snapshot | null = null;
        try {
          post = await createSnapshot({
            store: context.store,
            config: context.config,
            cwd: process.cwd(),
            profile,
            trigger: "watch",
            label: `${baseLabel} (after)`,
            onProgress: (message) => postSpinner.update(message),
          });
          const postDuration = Date.now() - postStarted;
          context.store.saveSnapshot(post, { durationMs: postDuration });
          postSpinner.succeed(`After: ${post.id} (${formatDuration(postDuration)})`);
        } catch (error) {
          postSpinner.fail("Could not read the machine after the command");
          context.store.updateRun(run.id, {
            exitCode: effectiveCode,
            signal: child.signal,
            durationMs: child.durationMs,
            stderrTail: tailText(child.stderr, keep),
            stdoutTail: tailText(child.stdout, keep),
          });
          context.store.logEvent("watch.post_failed", {
            runId: run.id,
            message: (error as Error).message,
          });
          throw error;
        }

        context.store.updateRun(run.id, {
          postSnapshot: post.id,
          exitCode: effectiveCode,
          signal: child.signal,
          durationMs: child.durationMs,
          stderrTail: tailText(child.stderr, keep),
          stdoutTail: tailText(child.stdout, keep),
          changeSignatures: [],
        });
        const updatedRun = context.store.getRun(run.id) ?? {
          ...run,
          postSnapshot: post.id,
          exitCode: effectiveCode,
          signal: child.signal,
          durationMs: child.durationMs,
          stderrTail: tailText(child.stderr, keep),
          stdoutTail: tailText(child.stdout, keep),
        };
        const explanation = explainRun(context.store, context.config, updatedRun);
        context.store.updateRun(run.id, {
          changeSignatures: explanation.changes.map((change) => change.signature),
        });
        updatedRun.changeSignatures = explanation.changes.map((change) => change.signature);
        context.store.recordChangeObservation(explanation.changes, failed);

        let caseRecord: CaseRecord | null = null;
        if (failed && options.why) {
          caseRecord = openCaseForRun(context.store, updatedRun, explanation);
        }
        context.store.logEvent("watch", {
          runId: updatedRun.id,
          exitCode: effectiveCode,
          durationMs: child.durationMs,
          changes: explanation.changes.length,
          caseId: caseRecord?.id ?? null,
        });

        if (context.json) {
          printJson({
            run: updatedRun,
            reference: {
              snapshot: reference.snapshotId,
              source: reference.snapshotId ? explanation.referenceSource : "none",
            },
            pre: context.store.getSnapshotMeta(pre.id),
            post: context.store.getSnapshotMeta(post.id),
            changes: explanation.changes,
            during: explanation.during,
            since: explanation.since,
            terminal: explanation.session,
            notCompared: explanation.notCompared,
            findings: explanation.findings,
            case: caseRecord,
          });
          return;
        }

        context.logger.blank();
        context.logger.raw(
          `${pc.bold(updatedRun.id)}  ${failed ? pc.red(`exit ${effectiveCode}`) : pc.green("exit 0")}  ${pc.dim(`${formatDuration(child.durationMs)}, ${formatRelativeTime(updatedRun.startedAt)}`)}`,
        );
        printExplanation(context, explanation, { leads: failed && options.why, limit: 12 });

        if (caseRecord) {
          context.logger.blank();
          context.logger.raw(`Opened ${pc.bold(caseRecord.id)}.`);
          context.logger.raw(
            pc.dim(
              `  ${context.logger.cyan(`evd show ${caseRecord.id}`)} for details, ${context.logger.cyan(`evd report --case ${caseRecord.id}`)} for a shareable file.`,
            ),
          );
        } else if (failed && !options.why) {
          context.logger.blank();
          context.logger.raw(pc.dim("  Leads skipped (--no-why). No case opened."));
        }
        if (failed && explanation.nonVolatileChanges.length === 0) {
          printNoChangeAdvice(context);
        }
      });
      process.exitCode = exitCode;
    });
}

function normalizeArgs(raw: string[]): string[] {
  const args = [...raw];
  while (args[0] === "--") args.shift();
  return args;
}

function shouldRefreshToolVersions(command: string): boolean {
  return (
    /\b(npm|pnpm|yarn|bun|pip|pip3|uv|cargo|dotnet|code|winget|choco|scoop)\b.*\b(install|uninstall|update|upgrade|add|remove|use)\b/i.test(
      command,
    ) ||
    /\b(install|uninstall|update|upgrade|add|remove)\b.*\b(npm|pnpm|yarn|bun|pip|pip3|uv|cargo|dotnet|code|winget|choco|scoop)\b/i.test(
      command,
    )
  );
}

function printNoChangeAdvice(context: CliContext): void {
  context.logger.blank();
  context.logger.raw(
    pc.dim("  The machine looks the same, so the cause is probably elsewhere. Worth checking:"),
  );
  context.logger.raw(pc.dim("    git status and git diff"));
  context.logger.raw(pc.dim("    the project's lockfile and node_modules"));
  context.logger.raw(pc.dim("    network access, remote services and expired credentials"));
}
