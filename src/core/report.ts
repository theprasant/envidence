import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRAND_CSS, LOGO_SVG } from "./brand.js";
import type { NotCompared } from "./diff.js";
import { fingerprintSnapshot } from "./fingerprint.js";
import { redactText } from "./redact.js";
import { buildRollbackPlan, canApplyAutomatically } from "./rollback.js";
import { explainRun, machineChanges, sessionChanges } from "./run.js";
import type { Store } from "./store.js";
import type {
  CaseRecord,
  Change,
  Config,
  Finding,
  JsonValue,
  RollbackPlan,
  RunRecord,
  SnapshotMeta,
} from "./types.js";
import { formatDuration, formatTimestamp, stripAnsi, truncate } from "./util.js";

export type ReportRedaction = "none" | "standard" | "strict";

export type ReportData = {
  schemaVersion: 1;
  generatedAt: string;
  envidenceVersion: string;
  redaction: ReportRedaction;
  store: string;
  fingerprint: string | null;
  case: CaseRecord | null;
  run: {
    id: string;
    command: string;
    cwd: string;
    exitCode: number | null;
    signal: string | null;
    startedAt: number;
    durationMs: number;
    errorLine: string | null;
  };
  reference: {
    id: string;
    source: string;
    label: string | null;
    createdAt: number | null;
  };
  findings: Finding[];
  /** Everything recorded, background noise included. */
  changes: Change[];
  /** Changed while the command ran. */
  during: Change[];
  /** Already different from the reference when the command started. */
  since: Change[];
  notCompared: NotCompared[];
  terminal: { reference: string | null; run: string | null };
  snapshots: Array<{
    id: string;
    label: string | null;
    profile: string;
    createdAt: number;
    trigger: string;
  }>;
  rollbackPlan: RollbackPlan | null;
};

export type ReportOptions = {
  caseRef?: string;
  runRef?: string;
  redaction?: ReportRedaction;
  home: string;
};

export function buildReportData(store: Store, config: Config, options: ReportOptions): ReportData {
  const caseRecord = options.caseRef ? store.getCase(options.caseRef) : null;
  if (options.caseRef && !caseRecord) throw new Error(`Case not found: ${options.caseRef}`);
  let run: RunRecord | null = null;
  if (options.runRef) {
    run = store.findRun(options.runRef);
    if (!run) throw new Error(`Run not found: ${options.runRef}`);
  } else if (caseRecord) {
    run = store.getRun(caseRecord.runId);
    if (!run) throw new Error(`Run for case ${caseRecord.id} is missing.`);
  } else {
    const latestCase = store.listCases(1)[0];
    if (latestCase) {
      run = store.getRun(latestCase.runId);
      if (run) return buildReportData(store, config, { ...options, caseRef: latestCase.id });
    }
    run = store.listRuns(1)[0] ?? null;
  }
  if (!run) throw new Error("Nothing to report yet. Run a command with `evd run -- <command>` first.");

  const explanation = explainRun(store, config, run, {
    includeVolatile: true,
  });
  const effectiveCase = caseRecord ?? store.caseForRun(run.id);
  const findings =
    effectiveCase && effectiveCase.findings.length > 0 ? effectiveCase.findings : explanation.findings;
  const post = explanation.post;
  const snapshotIds = [explanation.reference.id, explanation.pre.id, explanation.post.id];
  const snapshots = [...new Set(snapshotIds)]
    .map((id) => store.getSnapshotMeta(id))
    .filter((meta): meta is SnapshotMeta => meta !== null)
    .map((meta) => ({
      id: meta.id,
      label: meta.label,
      profile: meta.profile,
      createdAt: meta.createdAt,
      trigger: meta.trigger,
    }));
  let rollbackPlan: RollbackPlan | null = null;
  try {
    rollbackPlan = buildRollbackPlan(store, config, {
      caseRef: effectiveCase?.id,
      runRef: effectiveCase ? undefined : run.id,
    });
  } catch {
    rollbackPlan = null;
  }
  const data: ReportData = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    envidenceVersion: envidenceVersion(),
    redaction: options.redaction ?? "standard",
    store: store.home,
    fingerprint: fingerprintSnapshot(post).fingerprint,
    case: effectiveCase,
    run: {
      id: run.id,
      command: run.command,
      cwd: run.cwd,
      exitCode: run.exitCode,
      signal: run.signal,
      startedAt: run.startedAt,
      durationMs: run.durationMs,
      errorLine: errorLine(run),
    },
    reference: {
      id: explanation.reference.id,
      source: explanation.referenceSource,
      label: explanation.reference.label ?? null,
      createdAt: Date.parse(explanation.reference.createdAt) || null,
    },
    findings,
    changes: explanation.changes,
    during: explanation.during,
    since: explanation.since,
    notCompared: explanation.notCompared,
    terminal: {
      reference: explanation.reference.shell?.host ?? null,
      run: explanation.pre.shell?.host ?? null,
    },
    snapshots,
    rollbackPlan,
  };
  return redactReportData(data, options.redaction ?? "standard", post);
}

const REFERENCE_NAMES: Record<string, string> = {
  "last-success": "the last passing run of this command",
  saved: "your last save",
  baseline: "the snapshot you tagged good",
  latest: "the snapshot before this run",
  pre: "the start of the run",
};

function referenceName(data: ReportData): string {
  return REFERENCE_NAMES[data.reference.source] ?? "the snapshot before this run";
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** One plain sentence or two that say what the report found. */
export function reportSummary(data: ReportData): string {
  const during = machineChanges(data.during).length;
  const since = machineChanges(data.since).length;
  const exit = data.run.exitCode === null ? "stopped" : `exited with ${data.run.exitCode}`;
  const first = `\`${truncate(data.run.command, 60)}\` ${exit} after ${formatDuration(data.run.durationMs)}.`;
  if (during === 0 && since === 0) {
    return `${first} Nothing on the machine changed while it ran or since ${referenceName(data)}, so the cause is more likely in the project: the code, the lockfile, or a service it talks to.`;
  }
  const parts: string[] = [];
  if (during > 0) parts.push(`${plural(during, "thing")} changed on the machine while it ran`);
  if (since > 0)
    parts.push(
      `${plural(since, "thing")} ${since === 1 ? "was" : "were"} already different from ${referenceName(data)}`,
    );
  const lead = data.findings[0];
  const tail = lead ? ` Strongest lead: ${lead.title}.` : "";
  return `${first} ${capitalize(parts.join(", and "))}.${tail}`;
}

export function renderReportHtml(data: ReportData): string {
  const id = data.case?.id ?? data.run.id;
  const title = data.case?.title ?? `Run ${data.run.id}`;
  const during = machineChanges(data.during);
  const since = machineChanges(data.since);
  const terminal = sessionChanges(data.changes);
  const background = data.changes.filter((change) => change.volatile);
  const favicon = `data:image/svg+xml,${encodeURIComponent(LOGO_SVG)}`;
  const logo = LOGO_SVG.replace(/\s*xmlns="[^"]*"/, "").replace(
    "<svg",
    '<svg aria-hidden="true" class="logo"',
  );

  const warning =
    data.redaction === "none"
      ? `<p class="warning"><strong>Unredacted local report.</strong> It has real paths, your user name and this computer's name. Read it through before you share it.</p>`
      : "";

  const terminalNote =
    data.terminal.reference && data.terminal.run && data.terminal.reference !== data.terminal.run
      ? ` The reference was saved in ${esc(data.terminal.reference)} and this run happened in ${esc(data.terminal.run)}.`
      : "";

  const sections: string[] = [];

  sections.push(`<section id="during">
  <h2>While it ran</h2>
  ${during.length > 0 ? changeList(during) : `<p class="quiet">Nothing on the machine changed between the start and the end of the command.</p>`}
</section>`);

  if (data.reference.source !== "pre") {
    const when = data.reference.createdAt ? `, ${esc(formatTimestamp(data.reference.createdAt))}` : "";
    sections.push(`<section id="since">
  <h2>Before it ran</h2>
  <p class="quiet">Compared with ${esc(referenceName(data))} (<code>${esc(data.reference.id)}</code>${when}).</p>
  ${since.length > 0 ? changeList(since) : `<p class="quiet">No machine differences.</p>`}
</section>`);
  }

  if (terminal.length > 0) {
    sections.push(`<section id="terminal">
  <h2>Only in this terminal</h2>
  <p class="quiet">These come from the shell the command ran in, not from your saved settings. A new terminal may not have them.${terminalNote}</p>
  ${changeList(terminal)}
</section>`);
  }

  if (data.notCompared.length > 0) {
    const reasons = [...new Set(data.notCompared.map((item) => item.reason))];
    sections.push(
      `<p class="note"><strong>Not compared:</strong> ${esc(
        data.notCompared.map((item) => item.label).join(", "),
      )}. ${esc(capitalize(reasons.join("; ")))}.</p>`,
    );
  }

  sections.push(`<section id="leads">
  <h2>Leads</h2>
  ${
    data.findings.length > 0
      ? `<p class="quiet">Ranked by how likely each change is to explain the failure. They are correlations, so check the evidence before acting on one.</p>
  <ol class="leads">${data.findings.map(renderLead).join("\n")}</ol>`
      : `<p class="quiet">No leads. When the machine did not change, look at the project: recent commits, the lockfile, and any service the command depends on.</p>`
  }
</section>`);

  sections.push(renderPlan(data));
  sections.push(renderAllChanges(data, background.length));

  sections.push(`<section id="details">
  <h2>Run details</h2>
  <dl class="facts">
    <dt>Command</dt><dd><code>${esc(data.run.command)}</code></dd>
    <dt>Folder</dt><dd><code>${esc(data.run.cwd)}</code></dd>
    <dt>Exit</dt><dd>${esc(String(data.run.exitCode ?? "none"))}${data.run.signal ? ` (${esc(data.run.signal)})` : ""}</dd>
    <dt>Started</dt><dd>${esc(formatTimestamp(data.run.startedAt))}</dd>
    <dt>Took</dt><dd>${esc(formatDuration(data.run.durationMs))}</dd>
    ${data.run.errorLine ? `<dt>Error line</dt><dd><code>${esc(data.run.errorLine)}</code></dd>` : ""}
    <dt>Snapshots</dt><dd>${data.snapshots
      .map(
        (snapshot) =>
          `<code>${esc(snapshot.id)}</code> ${esc(snapshot.label ?? snapshot.trigger)}, ${esc(snapshot.profile)}`,
      )
      .join("<br>")}</dd>
    <dt>Fingerprint</dt><dd><code>${esc(data.fingerprint ?? "none")}</code></dd>
  </dl>
  <details class="raw"><summary>Raw data (JSON)</summary><pre id="raw"></pre></details>
</section>`);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · Envidence ${esc(id)}</title>
<link rel="icon" href="${esc(favicon)}">
<style>
${BRAND_CSS}
${REPORT_CSS}
</style>
</head>
<body>
<header class="top">
  <div class="brand">${logo}<span>Envidence report</span></div>
  <button type="button" class="theme" id="theme" aria-label="Switch light or dark">Dark</button>
</header>
<main>
  <p class="kicker"><code>${esc(id)}</code> · ${esc(formatTimestamp(Date.parse(data.generatedAt)))} · redaction: ${esc(data.redaction)}</p>
  <h1>${esc(title)}</h1>
  <p class="lede">${inlineCode(esc(reportSummary(data)))}</p>
  ${data.run.errorLine ? `<pre class="error">${esc(data.run.errorLine)}</pre>` : ""}
  ${warning}
  ${sections.join("\n")}
</main>
<footer>
  <p>Generated locally. No data left this machine. Envidence makes no network calls and has no telemetry.</p>
  <p>To see this in a terminal: <code>${esc(data.case ? `evd why ${data.case.id}` : `evd show ${data.run.id}`)}</code>. Envidence ${esc(data.envidenceVersion)}, report schema ${data.schemaVersion}.</p>
</footer>
<script id="envidence-data" type="application/json">${jsonForHtml(data)}</script>
<script>${REPORT_JS}</script>
</body>
</html>`;
}

function changeMark(change: Change): { mark: string; kind: string } {
  if (change.kind === "added") return { mark: "+", kind: "add" };
  if (change.kind === "removed") return { mark: "-", kind: "remove" };
  return { mark: "~", kind: "change" };
}

function changeList(changes: Change[]): string {
  return `<ul class="diff">${changes
    .map((change) => {
      const { mark, kind } = changeMark(change);
      return `<li class="${kind}"><span class="gutter" aria-hidden="true">${mark}</span><div><div class="what">${esc(change.label)} <span class="cat">${esc(change.category)}</span></div><div class="vals">${esc(truncate(change.summary, 300))}</div></div></li>`;
    })
    .join("")}</ul>`;
}

function renderLead(finding: Finding): string {
  return `<li class="lead">
  <div class="lead-head"><h3>${esc(finding.title)}</h3><span class="conf conf-${esc(finding.confidence)}">${esc(finding.confidence)}, ${finding.score}/100</span></div>
  <p>${esc(finding.description)}</p>
  <div class="ba"><span>before</span> ${renderValue(finding.before)}<span>after</span> ${renderValue(finding.after)}</div>
  <p class="fix"><strong>Try:</strong> ${esc(finding.fix)}</p>
  ${
    finding.evidence.length > 0
      ? `<details><summary>Why this ranks here</summary><ul>${finding.evidence.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></details>`
      : ""
  }
</li>`;
}

function renderPlan(data: ReportData): string {
  const plan = data.rollbackPlan;
  if (!plan || (plan.actions.length === 0 && plan.manual.length === 0)) return "";
  const automatic = plan.actions.filter((action) => canApplyAutomatically(action).ok);
  const scriptOnly = plan.actions.filter((action) => !canApplyAutomatically(action).ok);
  const list = (items: typeof plan.actions) =>
    `<ul class="steps">${items
      .map(
        (action) =>
          `<li><strong>${esc(action.title)}</strong>${action.requiresAdmin ? ' <span class="flag">needs admin</span>' : ""}<div class="quiet">${esc(action.description)}</div></li>`,
      )
      .join("")}</ul>`;
  const target = data.case ? `--case ${data.case.id}` : `--run ${data.run.id}`;
  return `<section id="restore">
  <h2>Putting it back</h2>
  <p class="quiet">A plan only. Nothing here has been run. Envidence only changes your own user settings, and only after you confirm in the terminal.</p>
  ${automatic.length > 0 ? `<h3>Envidence can do these</h3>${list(automatic)}` : ""}
  ${scriptOnly.length > 0 ? `<h3>In the script, for you to review and run</h3>${list(scriptOnly)}` : ""}
  ${
    plan.manual.length > 0
      ? `<h3>By hand</h3><ul class="steps">${plan.manual.map((step) => `<li>${esc(step)}</li>`).join("")}</ul>`
      : ""
  }
  <pre class="cmd">evd restore ${esc(target)}
evd restore ${esc(target)} --script restore.ps1
evd restore ${esc(target)} --apply</pre>
</section>`;
}

function renderAllChanges(data: ReportData, backgroundCount: number): string {
  if (data.changes.length === 0) return "";
  const duringSet = new Set(data.during.map((change) => change.signature));
  const rows = data.changes
    .map((change) => {
      const { mark, kind } = changeMark(change);
      const group = change.volatile ? "background" : change.scope === "session" ? "terminal" : "machine";
      const when = duringSet.has(change.signature) ? "during" : "before";
      return `<tr class="${kind}" data-group="${group}" data-cat="${esc(change.category)}">
  <td class="gutter" aria-hidden="true">${mark}</td>
  <td>${esc(change.label)}<div class="path">${esc(change.path)}</div></td>
  <td>${esc(change.category)}</td>
  <td>${when === "during" ? "while it ran" : "before"}</td>
  <td>${group === "terminal" ? "this terminal" : group}</td>
  <td class="v">${renderValue(change.before)}</td>
  <td class="v">${renderValue(change.after)}</td>
</tr>`;
    })
    .join("\n");
  const categories = [...new Set(data.changes.map((change) => change.category))].sort();
  return `<section id="all">
  <h2>Everything recorded</h2>
  <p class="quiet">${plural(data.changes.length, "difference")} in total, ${plural(backgroundCount, "background change")} among them (ports, clocks, editor variables). Background changes are hidden until you ask for them.</p>
  <div class="filters" role="group" aria-label="Filter">
    <button type="button" data-filter="machine" aria-pressed="true">Machine</button>
    <button type="button" data-filter="terminal" aria-pressed="false">This terminal</button>
    <button type="button" data-filter="background" aria-pressed="false">Background</button>
    <button type="button" data-filter="all" aria-pressed="false">All</button>
    <select id="cat" aria-label="Category"><option value="">All categories</option>${categories
      .map((category) => `<option>${esc(category)}</option>`)
      .join("")}</select>
  </div>
  <div class="scroll"><table class="all">
  <thead><tr><th aria-label="Kind"></th><th>Change</th><th>Category</th><th>When</th><th>Where</th><th>Before</th><th>After</th></tr></thead>
  <tbody>${rows}</tbody>
  </table></div>
  <p class="quiet empty-filter" hidden>Nothing matches this filter.</p>
</section>`;
}

function renderValue(value: JsonValue | undefined): string {
  if (value === null || value === undefined) return `<span class="none">none</span>`;
  if (typeof value === "object" && !Array.isArray(value) && value.secret === true) {
    return `<span class="none">hidden value</span>`;
  }
  if (typeof value === "string") return `<code>${esc(truncate(value, 300))}</code>`;
  return `<code>${esc(truncate(JSON.stringify(value), 300))}</code>`;
}

function inlineCode(escaped: string): string {
  return escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const REPORT_CSS = `
*{box-sizing:border-box}
html{background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-sans);-webkit-text-size-adjust:100%}
body{margin:0}
code,pre{font-family:var(--font-mono);font-size:.875em}
a{color:var(--accent)}
.top{display:flex;align-items:center;justify-content:space-between;max-width:960px;margin:0 auto;padding:20px 24px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:14px;color:var(--ink-soft)}
.logo{width:24px;height:24px;display:block}
.theme{font:inherit;font-size:13px;color:var(--muted);background:none;border:1px solid var(--rule);border-radius:var(--radius);padding:4px 10px;cursor:pointer}
.theme:hover{color:var(--ink);border-color:var(--muted)}
main{max-width:960px;margin:0 auto;padding:32px 24px 48px}
.kicker{margin:0;color:var(--muted);font-size:13px}
.kicker code{font-size:12px}
h1{font-size:clamp(28px,4vw,40px);line-height:1.15;letter-spacing:-.01em;margin:8px 0 12px;font-weight:600;text-wrap:balance}
.lede{font-size:18px;color:var(--ink-soft);max-width:68ch;margin:0 0 20px}
.lede code{background:var(--paper-raised);padding:1px 5px;border-radius:4px}
h2{font-size:20px;margin:0 0 6px;font-weight:600}
h3{font-size:15px;margin:18px 0 6px;font-weight:600}
section{border-top:1px solid var(--rule);padding:28px 0 8px;margin-top:28px}
.quiet{color:var(--muted);margin:0 0 12px;max-width:72ch}
.error{background:var(--remove-soft);border-left:3px solid var(--remove);padding:10px 14px;margin:0 0 16px;white-space:pre-wrap;word-break:break-word;border-radius:0 var(--radius) var(--radius) 0}
.warning{border:1px solid var(--change);background:var(--change-soft);padding:10px 14px;border-radius:var(--radius)}
.note{color:var(--ink-soft);font-size:14px;background:var(--paper-raised);padding:10px 14px;border-radius:var(--radius);margin:24px 0 0}
.diff{list-style:none;margin:8px 0 0;padding:0;border:1px solid var(--rule);border-radius:var(--radius);overflow:hidden;background:var(--paper-raised)}
.diff li{display:grid;grid-template-columns:28px 1fr;gap:0;border-top:1px solid var(--rule);padding:8px 12px 8px 0}
.diff li:first-child{border-top:0}
.gutter{font-family:var(--font-mono);font-weight:600;text-align:center}
.add .gutter{color:var(--add)}.remove .gutter{color:var(--remove)}.change .gutter{color:var(--change)}
.diff li.add{box-shadow:inset 3px 0 var(--add)}.diff li.remove{box-shadow:inset 3px 0 var(--remove)}.diff li.change{box-shadow:inset 3px 0 var(--change)}
.what{font-weight:500}
.cat{font-size:12px;color:var(--muted);font-weight:400;margin-left:6px}
.vals{font-family:var(--font-mono);font-size:13px;color:var(--ink-soft);word-break:break-word}
.leads{margin:8px 0 0;padding-left:22px}
.lead{padding:4px 0 14px}
.lead::marker{color:var(--muted);font-weight:600}
.lead-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px}
.lead h3{margin:0;font-size:17px}
.lead p{margin:6px 0}
.conf{font-size:12px;color:var(--muted);font-family:var(--font-mono)}
.conf-high{color:var(--remove)}
.ba{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:13px;margin:8px 0;word-break:break-word}
.ba span{color:var(--muted)}
.fix{background:var(--accent-soft);padding:8px 12px;border-radius:var(--radius)}
details{margin:6px 0}
summary{cursor:pointer;color:var(--muted);font-size:14px}
summary:hover{color:var(--ink)}
details ul{margin:6px 0;padding-left:20px;color:var(--ink-soft);font-size:14px}
.steps{padding-left:20px;margin:6px 0}
.steps li{margin:6px 0}
.flag{font-size:12px;color:var(--change);border:1px solid currentColor;border-radius:4px;padding:0 5px}
.cmd{background:var(--code-bg);color:var(--code-ink);padding:12px 14px;border-radius:var(--radius);overflow:auto;line-height:1.7}
.filters{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0}
.filters button,.filters select{font:inherit;font-size:13px;color:var(--ink-soft);background:var(--paper);border:1px solid var(--rule);border-radius:var(--radius);padding:4px 10px;cursor:pointer}
.filters button[aria-pressed="true"]{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.scroll{overflow:auto;border:1px solid var(--rule);border-radius:var(--radius)}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;vertical-align:top;padding:7px 10px;border-top:1px solid var(--rule)}
thead th{border-top:0;color:var(--muted);font-weight:500;background:var(--paper-raised);position:sticky;top:0}
td.gutter{width:24px;padding-right:0}
.path{font-family:var(--font-mono);font-size:12px;color:var(--muted);word-break:break-all}
td.v{max-width:260px;word-break:break-word}
.none{color:var(--muted);font-style:italic}
.facts{display:grid;grid-template-columns:max-content 1fr;gap:6px 18px;margin:8px 0 16px}
.facts dt{color:var(--muted)}
.facts dd{margin:0;word-break:break-word}
.raw pre{background:var(--paper-raised);padding:12px;border-radius:var(--radius);overflow:auto;max-height:480px;font-size:12px}
footer{max-width:960px;margin:0 auto;padding:20px 24px 40px;border-top:1px solid var(--rule);color:var(--muted);font-size:13px}
footer p{margin:4px 0}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media (max-width:640px){main{padding-top:20px}.lede{font-size:16px}.facts{grid-template-columns:1fr}.facts dt{margin-top:6px}}
@media print{
  :root{color-scheme:light}
  html{background:#fff;color:#000;font-size:12px}
  .theme,.filters,.empty-filter{display:none}
  section{break-inside:auto}
  .lead,.diff li{break-inside:avoid}
  tr{display:table-row!important}
  details>*{display:block}
  .scroll{overflow:visible;border:0}
  .cmd{background:#f2f2f2;color:#000}
}
`;

const REPORT_JS = `
(function(){
  var root=document.documentElement,btn=document.getElementById("theme");
  function dark(){return root.dataset.theme?root.dataset.theme==="dark":matchMedia("(prefers-color-scheme: dark)").matches}
  function label(){btn.textContent=dark()?"Light":"Dark"}
  try{var saved=localStorage.getItem("envidence-theme");if(saved)root.dataset.theme=saved}catch(e){}
  label();
  btn.addEventListener("click",function(){root.dataset.theme=dark()?"light":"dark";try{localStorage.setItem("envidence-theme",root.dataset.theme)}catch(e){}label()});
  var group="machine",cat="",rows=[].slice.call(document.querySelectorAll("table.all tbody tr")),empty=document.querySelector(".empty-filter");
  function apply(){var shown=0;rows.forEach(function(r){var ok=(group==="all"||r.dataset.group===group)&&(!cat||r.dataset.cat===cat);r.hidden=!ok;if(ok)shown++});if(empty)empty.hidden=shown>0||rows.length===0}
  [].forEach.call(document.querySelectorAll("[data-filter]"),function(b){b.addEventListener("click",function(){group=b.dataset.filter;[].forEach.call(document.querySelectorAll("[data-filter]"),function(o){o.setAttribute("aria-pressed",String(o===b))});apply()})});
  var sel=document.getElementById("cat");if(sel)sel.addEventListener("change",function(){cat=sel.value;apply()});
  apply();
  var raw=document.getElementById("raw"),data=document.getElementById("envidence-data");
  var details=raw&&raw.closest("details");
  if(details)details.addEventListener("toggle",function(){if(details.open&&!raw.textContent){try{raw.textContent=JSON.stringify(JSON.parse(data.textContent),null,2)}catch(e){raw.textContent=data.textContent}}});
  window.addEventListener("beforeprint",function(){[].forEach.call(document.querySelectorAll("details"),function(d){d.open=true})});
})();
`;
export function writeReport(file: string, data: ReportData): { file: string; bytes: number } {
  const html = renderReportHtml(data);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, html, "utf8");
  return { file, bytes: Buffer.byteLength(html) };
}

function errorLine(run: RunRecord): string | null {
  const lines = stripAnsi(run.stderrTail ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const matched = lines.find((line) => /error|exception|failed|fatal|TS\d+/i.test(line));
  return truncate(matched ?? (lines[lines.length - 1] as string), 300);
}

function redactReportData(
  data: ReportData,
  level: ReportRedaction,
  post: ReturnType<typeof explainRun>["post"],
): ReportData {
  const home = process.env.USERPROFILE ?? os.homedir();
  const username = post.host.username;
  // Standard keeps paths (minus the home folder) so the report stays useful. Strict hides the project too.
  // The folder evd report runs from is never used here: it has nothing to do with the case.
  const replacements: Array<[string, string]> = [
    [home, "~"],
    [path.join(home, username), "~"],
    [`C:\\Users\\${username}`, "<home>"],
    [`/home/${username}`, "<home>"],
    [`/Users/${username}`, "<home>"],
    [post.host.hostname, "<host>"],
  ].filter(([value]) => Boolean(value)) as Array<[string, string]>;
  if (level === "strict") {
    if (post.project) {
      replacements.push([post.project.root, "<project>"]);
      replacements.push([post.project.id, "<project-id>"]);
      replacements.push([path.basename(post.project.root), "<project-name>"]);
      if (post.project.git) {
        replacements.push([post.project.git.branch, "<branch>"]);
        replacements.push([post.project.git.commit, "<commit>"]);
      }
    }
    for (const service of post.services) {
      if (service.name.length > 3) replacements.push([service.name, "<service>"]);
    }
  }
  replacements.sort((a, b) => b[0].length - a[0].length);

  const walk = (value: unknown, key = ""): unknown => {
    if (typeof value === "string") {
      if (
        key === "category" ||
        key === "rule" ||
        key === "confidence" ||
        key === "type" ||
        key === "status"
      ) {
        return value;
      }
      let out = value;
      if (level !== "none") {
        for (const [from, to] of replacements) {
          if (!from) continue;
          out = out.split(from).join(to);
        }
      }
      if (level === "standard" || level === "strict") {
        out = out.replace(
          /\b(?!(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.)(?:\d{1,3}\.){3}\d{1,3}\b/g,
          "<ip>",
        );
      }
      if (level === "strict") {
        out = out
          .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<path>")
          .replace(/\/(?:Users|home|var|etc|opt|private)\/[^\s"'<>]+/g, "<path>")
          .replace(/\b[0-9a-f]{40}\b/g, "<commit>");
      }
      return redactText(out);
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (record.secret === true) return { secret: true, redacted: "<redacted>" };
      const out: Record<string, unknown> = {};
      for (const [childKey, childValue] of Object.entries(record)) {
        out[childKey] = walk(childValue, childKey);
      }
      return out;
    }
    return value;
  };
  return walk(data) as ReportData;
}

function envidenceVersion(): string {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "1.0.0";
  } catch {
    return "1.0.0";
  }
}

function jsonForHtml(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("</script", "<\\/script");
}

function esc(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
