#!/usr/bin/env node
// Fails when user-facing text has em or en dashes, arrows, or phrases we decided not to use.
// Usage: node scripts/check-copy.mjs <file or folder>...
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const EXTENSIONS = new Set([".ts", ".tsx", ".mjs", ".js", ".json", ".md", ".css", ".html"]);
const SKIP_DIRS = new Set(["node_modules", ".next", "out", "dist", ".git", ".envidence"]);

const CHARACTERS = [
  ["—", "em dash"],
  ["–", "en dash"],
  ["→", "arrow, write -> or reword"],
  ["←", "arrow"],
];

const PHRASES = [
  /\bseamless(ly)?\b/i,
  /\beffortless(ly)?\b/i,
  /\bsupercharge/i,
  /\bgame[- ]changer\b/i,
  /\bunlock (the|your)\b/i,
  /\bleverag(e|es|ing)\b/i,
  /\bdelve\b/i,
  /\bblazing(ly)? fast\b/i,
  /\bit worked yesterday\b/i,
  /\bchain of custody\b/i,
  /\bblack box\b/i,
  /\bevery change leaves a trace\b/i,
  /\byour code has git\b/i,
  /\btop suspect\b/i,
  /\bin today's\b/i,
];

function* walk(target) {
  const stat = statSync(target);
  if (stat.isFile()) {
    if (EXTENSIONS.has(path.extname(target))) yield target;
    return;
  }
  for (const entry of readdirSync(target)) {
    if (SKIP_DIRS.has(entry)) continue;
    yield* walk(path.join(target, entry));
  }
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error("usage: check-copy <file or folder>...");
  process.exit(2);
}

const problems = [];
for (const target of targets) {
  for (const file of walk(target)) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (line.includes("check-copy: allow")) return;
      for (const [character, name] of CHARACTERS) {
        if (line.includes(character)) problems.push(`${file}:${index + 1}  ${name}`);
      }
      for (const phrase of PHRASES) {
        const match = line.match(phrase);
        if (match) problems.push(`${file}:${index + 1}  "${match[0]}"`);
      }
    });
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(`\n${problems.length} copy problem${problems.length === 1 ? "" : "s"}.`);
  process.exit(1);
}
console.log("Copy check passed.");
