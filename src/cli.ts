#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { Command } from "commander";
import pc from "picocolors";
import { registerBaseline, registerTag } from "./commands/baseline.js";
import { registerCase } from "./commands/case.js";
import { registerConfig } from "./commands/config.js";
import { registerDemo } from "./commands/demo.js";
import { registerDiff } from "./commands/diff.js";
import { registerDoctor } from "./commands/doctor.js";
import { registerExport } from "./commands/export.js";
import { registerFingerprint } from "./commands/fingerprint.js";
import { registerHook } from "./commands/hook.js";
import { registerInit } from "./commands/init.js";
import { registerLog } from "./commands/log.js";
import { registerPrune } from "./commands/prune.js";
import { registerReport } from "./commands/report.js";
import { registerRollback } from "./commands/rollback.js";
import { registerRun } from "./commands/run.js";
import { registerSave } from "./commands/save.js";
import { registerShow } from "./commands/show.js";
import { registerStatus } from "./commands/status.js";
import { registerUi } from "./commands/ui.js";
import { registerUndo } from "./commands/undo.js";
import { registerWhy } from "./commands/why.js";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

const program = new Command();

program
  .name("evd")
  .description("Keeps a history of your dev machine and shows what changed when something breaks")
  .version(packageJson.version, "-v, --version", "print the version")
  .option("--store <path>", "store folder (default: ENVIDENCE_HOME or your user data folder)")
  .option("--json", "print JSON instead of text")
  .option("--quiet", "print less")
  .option("--verbose", "print more, including stack traces")
  .showHelpAfterError();

registerInit(program);
registerSave(program);
registerStatus(program);
registerDiff(program);
registerLog(program);
registerShow(program);
registerRun(program);
registerWhy(program);
registerTag(program);
registerCase(program);
registerReport(program);
registerExport(program);
registerRollback(program);
registerUndo(program);
registerUi(program);
registerHook(program);
registerDoctor(program);
registerConfig(program);
registerPrune(program);
registerDemo(program);
registerFingerprint(program);
registerBaseline(program);

const GROUPS: Array<[string, Array<[string, string]>]> = [
  [
    "Every day",
    [
      ["init", "create the store and save the first snapshot"],
      ["save [-m label]", "save a snapshot of this machine"],
      ["status", "what changed since your last save"],
      ["diff [from] [to]", "compare two snapshots, or one with right now"],
      ["log", "list snapshots (--runs, --cases)"],
      ["tag good [id]", "mark a snapshot as known good"],
    ],
  ],
  [
    "When something breaks",
    [
      ["run -- <command>", "run a command and record what changed around it"],
      ["why [id]", "explain the latest failure, strongest lead first"],
      ["show [id]", "show a case, run or snapshot"],
    ],
  ],
  [
    "Share and compare",
    [
      ["report", "write a single HTML file you can attach to an issue"],
      ["export", "write a redacted file describing this machine"],
      ["compare <file>", "compare this machine with someone else's export"],
      ["ui", "open the local dashboard"],
    ],
  ],
  [
    "Undo",
    [
      ["restore --case <id>", "plan how to undo changes (--apply to do it)"],
      ["undo", "reverse the last applied restore"],
    ],
  ],
  [
    "Housekeeping",
    [
      ["hook install", "save automatically when you cd into a project"],
      ["doctor", "check the store and collectors"],
      ["config", "read or change settings"],
      ["gc", "delete old snapshots (dry run unless --yes)"],
      ["demo", "try everything on built-in sample data"],
    ],
  ],
];

program.helpInformation = () => {
  const lines: string[] = [];
  lines.push(`evd ${packageJson.version}, keeps a history of your dev machine.`);
  lines.push("");
  lines.push(`Usage: evd <command> [options]    (envidence works too)`);
  for (const [title, commands] of GROUPS) {
    lines.push("");
    lines.push(pc.bold(title));
    for (const [name, text] of commands) lines.push(`  ${name.padEnd(22)} ${pc.dim(text)}`);
  }
  lines.push("");
  lines.push(pc.bold("Options"));
  lines.push(`  ${"--store <path>".padEnd(22)} ${pc.dim("use a different store folder")}`);
  lines.push(`  ${"--json".padEnd(22)} ${pc.dim("print JSON")}`);
  lines.push(`  ${"--quiet, --verbose".padEnd(22)} ${pc.dim("print less or more")}`);
  lines.push(`  ${"-v, --version".padEnd(22)} ${pc.dim("print the version")}`);
  lines.push("");
  lines.push(pc.bold("A typical first session"));
  lines.push("  evd init");
  lines.push("  evd run -- npm test");
  lines.push("  evd why");
  lines.push("");
  lines.push(pc.dim("evd <command> --help shows every option. Docs: https://envidence.prasant.dev/docs/"));
  return `${lines.join("\n")}\n`;
};

program.exitOverride();

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    const commanderError = error as { code?: string; exitCode?: number; message?: string };
    if (
      commanderError.code === "commander.helpDisplayed" ||
      commanderError.code === "commander.version" ||
      commanderError.code === "commander.help"
    ) {
      return;
    }
    const message = commanderError.message ?? (error as Error).message ?? String(error);
    process.stderr.write(`${pc.red("error:")} ${message.replace(/^error:\s*/i, "")}\n`);
    if (process.argv.includes("--verbose") && error instanceof Error && error.stack) {
      process.stderr.write(`${pc.dim(error.stack)}\n`);
    }
    process.exitCode = commanderError.exitCode && commanderError.exitCode > 0 ? commanderError.exitCode : 1;
  }
}

await main();

export { program };
