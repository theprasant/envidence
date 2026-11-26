import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { capture } from "../cli/capture.js";
import type { CliContext } from "../cli/context.js";
import { printJson, withContext } from "../cli/context.js";
import { comparePortable, type PortableExport, parsePortable, toPortable } from "../core/portable.js";
import type { JsonValue } from "../core/types.js";
import { truncate } from "../core/util.js";

const version = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

async function portableNow(context: CliContext, ref: string | undefined): Promise<PortableExport> {
  if (ref) return toPortable(context.store.getSnapshot(ref), version);
  const { snapshot } = await capture(context, { profile: "full", trigger: "status" });
  return toPortable(snapshot, version);
}

export function registerExport(program: Command): void {
  program
    .command("export")
    .description("Write a small, redacted file describing this machine, to compare with someone else's")
    .option("-o, --out <file>", "where to write it", "envidence-export.json")
    .option("--snapshot <id>", "export a saved snapshot instead of reading the machine now")
    .option("--stdout", "print the export instead of writing a file")
    .addHelpText(
      "after",
      `
The file lists tool versions, global packages, which env vars exist, and hashes of
lockfiles and env values. It has no paths, host name, user name or env values.
Open it and read it before you send it to anyone.`,
    )
    .action(async (options: { out: string; snapshot?: string; stdout?: boolean }, command: Command) => {
      await withContext(command, async (context) => {
        const data = await portableNow(context, options.snapshot);
        const text = `${JSON.stringify(data, null, 2)}\n`;
        if (options.stdout) {
          process.stdout.write(text);
          return;
        }
        const out = path.resolve(options.out);
        writeFileSync(out, text, "utf8");
        if (context.json) return printJson({ out, facts: Object.keys(data.facts).length });
        context.logger.success(`Wrote ${out} (${Object.keys(data.facts).length} facts)`);
        context.logger.raw(pc.dim(`  The other person runs: evd compare ${path.basename(out)}`));
      });
    });

  program
    .command("compare")
    .description("Compare this machine with an export from another machine")
    .argument("<theirs>", "an export file from `evd export`")
    .argument("[mine]", "a second export to compare against instead of this machine")
    .option("--snapshot <id>", "use a saved snapshot for this machine instead of reading it now")
    .action(
      async (
        theirsFile: string,
        mineFile: string | undefined,
        options: { snapshot?: string },
        command: Command,
      ) => {
        await withContext(command, async (context) => {
          const theirs = parsePortable(readFileSync(theirsFile, "utf8"));
          const mine = mineFile
            ? parsePortable(readFileSync(mineFile, "utf8"))
            : await portableNow(context, options.snapshot);
          const differences = comparePortable(mine, theirs);
          if (context.json) return printJson({ mine: mine.machine, theirs: theirs.machine, differences });
          const { logger } = context;
          logger.raw(`${pc.bold("Mine")}    ${mine.machine.os} ${mine.machine.build}`);
          logger.raw(`${pc.bold("Theirs")}  ${theirs.machine.os} ${theirs.machine.build}`);
          logger.blank();
          if (differences.length === 0) {
            logger.raw(pc.green("  No differences in tools, packages, env vars or project files."));
            return;
          }
          let group = "";
          for (const item of differences) {
            if (item.group !== group) {
              group = item.group;
              logger.raw(pc.bold(group));
            }
            logger.raw(`  ${item.name.padEnd(38)} ${show(item.mine).padEnd(24)} ${show(item.theirs)}`);
          }
          logger.blank();
          logger.raw(
            pc.dim(
              `  ${differences.length} differences. Columns: mine, theirs. "missing" means not installed or not set.`,
            ),
          );
        });
      },
    );
}

function show(value: JsonValue): string {
  if (value === null || value === undefined) return pc.dim("missing");
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.startsWith("sha256:")) return pc.dim(`different (${text.slice(7, 13)})`);
  return truncate(text, 24);
}
