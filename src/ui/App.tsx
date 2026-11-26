import { type ReactElement, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import logoSvg from "../brand/logo.svg?raw";
import { ApiError, api, clearSessionToken, downloadCaseReport, readSessionToken } from "./api.js";
import type {
  Bootstrap,
  CaseDetail,
  CaseSummary,
  Change,
  Finding,
  JsonValue,
  NotCompared,
  PlanResult,
  RunSummary,
  SnapshotDetail,
  StatusResult,
} from "./types.js";

type Route =
  | { page: "status" }
  | { page: "cases" }
  | { page: "case"; id: string }
  | { page: "runs" }
  | { page: "snapshots" }
  | { page: "snapshot"; id: string }
  | { page: "settings" };

export function App(): ReactElement {
  const [token] = useState(() => readSessionToken());
  if (!token) return <TokenGate />;
  return <Dashboard />;
}

function Dashboard(): ReactElement {
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  const theme = useTheme();

  const load = useCallback(async () => {
    try {
      setBoot(await api<Bootstrap>("/api/bootstrap"));
      setError(null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) clearSessionToken();
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void load();
    const onHash = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [load]);

  useEffect(() => {
    document.title = `${routeTitle(route)} · Envidence`;
  }, [route]);

  return (
    <div className="shell">
      <Sidebar boot={boot} route={route} theme={theme} />
      <main className="main" id="main">
        {error ? (
          <ErrorBox title="The dashboard could not load your store" message={error}>
            <button type="button" className="button" onClick={() => void load()}>
              Try again
            </button>
          </ErrorBox>
        ) : !boot ? (
          <Loading label="Loading your store" />
        ) : (
          <Page boot={boot} route={route} reload={load} />
        )}
      </main>
    </div>
  );
}

function Page(props: { boot: Bootstrap; route: Route; reload: () => Promise<void> }): ReactElement {
  const { boot, route } = props;
  switch (route.page) {
    case "status":
      return <StatusPage boot={boot} />;
    case "cases":
      return <CasesPage cases={boot.cases} />;
    case "case":
      return <CasePage id={route.id} />;
    case "runs":
      return <RunsPage runs={boot.runs} />;
    case "snapshots":
      return <SnapshotsPage boot={boot} />;
    case "snapshot":
      return <SnapshotPage id={route.id} />;
    case "settings":
      return <SettingsPage boot={boot} />;
  }
}

/* ------------------------------------------------------------------ shell */

function Logo(): ReactElement {
  // The SVG comes from src/brand/logo.svg, the same file the report and docs use.
  // biome-ignore lint/security/noDangerouslySetInnerHtml: static file bundled at build time
  return <span className="logo" aria-hidden="true" dangerouslySetInnerHTML={{ __html: logoSvg }} />;
}

function Sidebar(props: { boot: Bootstrap | null; route: Route; theme: ThemeControl }): ReactElement {
  const { boot, route, theme } = props;
  const active = (page: string) => route.page === page || route.page === page.replace(/s$/, "");
  const items: Array<{ page: string; href: string; label: string; count?: number }> = [
    { page: "status", href: "#/", label: "Status" },
    { page: "cases", href: "#/cases", label: "Failures", count: boot?.cases.length },
    { page: "runs", href: "#/runs", label: "Runs", count: boot?.runs.length },
    { page: "snapshots", href: "#/snapshots", label: "Snapshots", count: boot?.snapshots.length },
    { page: "settings", href: "#/settings", label: "Settings" },
  ];
  return (
    <aside className="sidebar">
      <a className="brand" href="#/">
        <Logo />
        <span>Envidence</span>
      </a>
      <nav aria-label="Main">
        <ul>
          {items.map((item) => (
            <li key={item.page}>
              <a href={item.href} aria-current={active(item.page) ? "page" : undefined}>
                <span>{item.label}</span>
                {item.count !== undefined && item.count > 0 ? (
                  <span className="count">{item.count}</span>
                ) : null}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="sidebar-foot">
        <label className="theme-pick">
          <span>Theme</span>
          <select value={theme.value} onChange={(event) => theme.set(event.target.value as ThemeValue)}>
            <option value="system">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        {boot ? (
          <p className="store" title={boot.store.home}>
            {boot.product.version} · <code>{shortPath(boot.store.home)}</code>
          </p>
        ) : null}
      </div>
    </aside>
  );
}

function TokenGate(): ReactElement {
  return (
    <div className="gate">
      <Logo />
      <h1>Open the dashboard from your terminal</h1>
      <p>
        The dashboard needs the session key that <code>evd ui</code> prints. Run it again and open the link it
        shows, or paste that link here.
      </p>
      <Command text="evd ui" />
    </div>
  );
}

/* ----------------------------------------------------------------- status */

function StatusPage(props: { boot: Bootstrap }): ReactElement {
  const { boot } = props;
  const [result, setResult] = useState<StatusResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest =
    boot.snapshots.find((snapshot) =>
      ["manual", "auto", "baseline", "schedule"].includes(snapshot.trigger),
    ) ?? boot.store.latestSnapshot;
  const good = boot.store.activeBaseline;

  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await api<StatusResult>("/api/status"));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  if (!latest) {
    return (
      <>
        <PageHead title="Status" />
        <Empty title="Nothing saved yet">
          <p>Save the first snapshot from a terminal. After that, this page compares the machine with it.</p>
          <Command text="evd init" />
        </Empty>
      </>
    );
  }

  const machine = result ? machineOnly(result.changes) : [];
  const terminal = result ? terminalOnly(result.changes) : [];
  const hidden = result ? result.changes.filter((change) => change.volatile).length : 0;

  return (
    <>
      <PageHead title="Status">
        <p className="lede">
          Your last save is <SnapshotLink meta={latest} />, {ago(latest.createdAt)}
          {latest.profile === "full" ? "" : ", a quick snapshot"}.
          {good ? (
            <>
              {" "}
              The snapshot tagged good is <a href={`#/snapshots/${good.snapshotId}`}>{good.snapshotId}</a>
              {boot.store.baselineDrift !== null
                ? `, and ${plural(boot.store.baselineDrift, "thing")} differ${boot.store.baselineDrift === 1 ? "s" : ""} from it now.`
                : "."}
            </>
          ) : null}
        </p>
      </PageHead>

      <section className="block">
        <div className="block-head">
          <h2>Since your last save</h2>
          <button type="button" className="button" onClick={() => void check()} disabled={busy}>
            {busy ? "Reading this machine..." : result ? "Check again" : "Check now"}
          </button>
        </div>
        {error ? <ErrorBox title="The check failed" message={error} /> : null}
        {!result && !busy ? (
          <p className="quiet">
            Reads this machine the same way the last save did and compares the two. Nothing is saved. It is
            the same as running <code>evd status</code>.
          </p>
        ) : null}
        {busy ? <Loading label="Reading this machine. This takes a few seconds." /> : null}
        {result && !busy ? (
          <>
            {machine.length === 0 ? (
              <p className="ok">Nothing on the machine changed since that save.</p>
            ) : (
              <ChangeList changes={machine} />
            )}
            {terminal.length > 0 ? (
              <>
                <h3>Only in the terminal that started the dashboard</h3>
                <p className="quiet">These are not saved settings. A new terminal may not have them.</p>
                <ChangeList changes={terminal} />
              </>
            ) : null}
            <NotComparedNote items={result.notCompared} />
            {hidden > 0 ? (
              <p className="quiet small">
                {plural(hidden, "background change")} hidden (ports, clocks, editor variables).
              </p>
            ) : null}
          </>
        ) : null}
      </section>

      <section className="block">
        <div className="block-head">
          <h2>Recent failures</h2>
          {boot.cases.length > 5 ? <a href="#/cases">All {boot.cases.length}</a> : null}
        </div>
        {boot.cases.length === 0 ? (
          <p className="quiet">
            None yet. Run a command through Envidence, for example <code>evd run -- npm test</code>, and
            failed runs show up here.
          </p>
        ) : (
          <CaseRows cases={boot.cases.slice(0, 5)} />
        )}
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ cases */

function CasesPage(props: { cases: CaseSummary[] }): ReactElement {
  return (
    <>
      <PageHead title="Failures">
        <p className="lede">
          Every command that failed under <code>evd run</code>, newest first.
        </p>
      </PageHead>
      {props.cases.length === 0 ? (
        <Empty title="No failures recorded">
          <p>Run a command through Envidence. When it fails, it shows up here with what changed around it.</p>
          <Command text="evd run -- npm test" />
        </Empty>
      ) : (
        <CaseRows cases={props.cases} />
      )}
    </>
  );
}

function CaseRows(props: { cases: CaseSummary[] }): ReactElement {
  return (
    <ul className="rows">
      {props.cases.map((record) => (
        <li key={record.id}>
          <a href={`#/cases/${record.id}`} className="row">
            <span className="row-main">
              <span className="row-title">{record.title}</span>
              <span className="row-sub">
                {record.topFinding ? (
                  <>
                    Lead: {record.topFinding.title}{" "}
                    <span className={`conf conf-${record.topFinding.confidence}`}>
                      {record.topFinding.confidence}
                    </span>
                  </>
                ) : (
                  "No machine changes"
                )}
              </span>
            </span>
            <span className="row-meta">
              <code>{record.id}</code>
              <span>{ago(record.createdAt)}</span>
              {record.rollbackId ? <span className="tag">restored</span> : null}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function CasePage(props: { id: string }): ReactElement {
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    api<CaseDetail>(`/api/cases/${encodeURIComponent(props.id)}`)
      .then((value) => live && setDetail(value))
      .catch((caught) => live && setError(errorMessage(caught)));
    return () => {
      live = false;
    };
  }, [props.id]);

  if (error) return <ErrorBox title={`Could not open ${props.id}`} message={error} />;
  if (!detail) return <Loading label={`Opening ${props.id}`} />;

  const during = machineOnly(detail.during ?? []);
  const since = machineOnly(detail.since ?? []);
  const terminal = terminalOnly(detail.changes);
  const errorLine = pickErrorLine(detail.run.stderrTail);
  const reference = referenceName(detail.referenceSource);
  const hosts = detail.terminal;

  return (
    <>
      <PageHead
        kicker={
          <>
            <a href="#/cases">Failures</a> / <code>{detail.case.id}</code> ·{" "}
            {formatDate(detail.case.createdAt)}
          </>
        }
        title={detail.case.title}
        actions={<ReportButton caseId={detail.case.id} />}
      >
        <p className="lede">{caseSummary(detail, during.length, since.length)}</p>
        {errorLine ? <pre className="error-line">{errorLine}</pre> : null}
      </PageHead>

      <section className="block">
        <h2>While it ran</h2>
        {during.length === 0 ? (
          <p className="quiet">
            Nothing on the machine changed between the start and the end of the command.
          </p>
        ) : (
          <ChangeList changes={during} />
        )}
      </section>

      {detail.referenceSource !== "pre" ? (
        <section className="block">
          <h2>Before it ran</h2>
          <p className="quiet">
            Compared with {reference} (<SnapshotLink meta={detail.reference} />,{" "}
            {formatDate(detail.reference.createdAt)}).
          </p>
          {since.length === 0 ? (
            <p className="quiet">No machine differences.</p>
          ) : (
            <ChangeList changes={since} />
          )}
        </section>
      ) : null}

      {terminal.length > 0 ? (
        <section className="block">
          <h2>Only in this terminal</h2>
          <p className="quiet">
            These come from the shell the command ran in, not from your saved settings. A new terminal may not
            have them.
            {hosts?.reference && hosts.run && hosts.reference !== hosts.run
              ? ` The reference was saved in ${hosts.reference} and the run happened in ${hosts.run}.`
              : ""}
          </p>
          <ChangeList changes={terminal} />
        </section>
      ) : null}

      <NotComparedNote items={detail.notCompared ?? []} />

      <section className="block">
        <h2>Leads</h2>
        {detail.findings.length === 0 ? (
          <p className="quiet">
            No leads. When the machine did not change, look at the project: recent commits, the lockfile, and
            any service the command depends on.
          </p>
        ) : (
          <>
            <p className="quiet">
              Ranked by how likely each change is to explain the failure. They are correlations, so check the
              evidence before acting on one.
            </p>
            <ol className="leads">
              {detail.findings.map((finding) => (
                <Lead key={finding.signature} finding={finding} />
              ))}
            </ol>
          </>
        )}
      </section>

      <RestorePlan caseId={detail.case.id} />

      <AllChanges changes={detail.changes} during={detail.during ?? []} />

      <section className="block">
        <h2>Run details</h2>
        <dl className="facts">
          <dt>Command</dt>
          <dd>
            <code>{detail.run.command}</code>
          </dd>
          <dt>Folder</dt>
          <dd>
            <code>{detail.run.cwd}</code>
          </dd>
          <dt>Exit</dt>
          <dd>
            {detail.run.exitCode ?? "none"}
            {detail.run.signal ? ` (${detail.run.signal})` : ""}
          </dd>
          <dt>Started</dt>
          <dd>{formatDate(detail.run.startedAt)}</dd>
          <dt>Took</dt>
          <dd>{formatDuration(detail.run.durationMs)}</dd>
          <dt>Snapshots</dt>
          <dd>
            <SnapshotLink meta={detail.pre} /> before,{" "}
            {detail.post ? <SnapshotLink meta={detail.post} /> : "none"} after
          </dd>
          <dt>Fingerprint</dt>
          <dd>
            <code>{detail.fingerprint}</code>
          </dd>
        </dl>
        {detail.run.stderrTail ? (
          <details>
            <summary>Last lines of output</summary>
            <pre className="output">{detail.run.stderrTail}</pre>
          </details>
        ) : null}
        <p className="quiet small">
          In a terminal: <code>evd why {detail.case.id}</code>
        </p>
      </section>
    </>
  );
}

function ReportButton(props: { caseId: string }): ReactElement {
  const [redaction, setRedaction] = useState("standard");
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");
  const download = async () => {
    setState("busy");
    try {
      await downloadCaseReport(props.caseId, redaction);
      setState("idle");
    } catch {
      setState("error");
    }
  };
  return (
    <div className="report-button">
      <select value={redaction} onChange={(event) => setRedaction(event.target.value)} aria-label="Redaction">
        <option value="standard">Standard redaction</option>
        <option value="strict">Strict, for public issues</option>
      </select>
      <button type="button" className="button" onClick={() => void download()} disabled={state === "busy"}>
        {state === "busy" ? "Writing..." : "Download report"}
      </button>
      {state === "error" ? <span className="small bad">Failed. Try evd report in a terminal.</span> : null}
    </div>
  );
}

function Lead(props: { finding: Finding }): ReactElement {
  const { finding } = props;
  return (
    <li className="lead">
      <div className="lead-head">
        <h3>{finding.title}</h3>
        <span className={`conf conf-${finding.confidence}`}>
          {finding.confidence}, {finding.score}/100
        </span>
      </div>
      <p>{finding.description}</p>
      <dl className="ba">
        <dt>before</dt>
        <dd>
          <Value value={finding.before} />
        </dd>
        <dt>after</dt>
        <dd>
          <Value value={finding.after} />
        </dd>
      </dl>
      <p className="fix">
        <strong>Try:</strong> {finding.fix}
      </p>
      {finding.evidence.length > 0 ? (
        <details>
          <summary>Why this ranks here</summary>
          <ul>
            {finding.evidence.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

function RestorePlan(props: { caseId: string }): ReactElement | null {
  const [result, setResult] = useState<PlanResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<PlanResult>(`/api/rollback/plan?case=${encodeURIComponent(props.caseId)}`)
      .then((value) => live && setResult(value))
      .catch((caught) => live && setError(errorMessage(caught)));
    return () => {
      live = false;
    };
  }, [props.caseId]);

  if (error) {
    return (
      <section className="block">
        <h2>Putting it back</h2>
        <p className="quiet">No plan for this failure: {error}</p>
      </section>
    );
  }
  if (!result) return null;
  const { plan } = result;
  if (plan.actions.length === 0 && plan.manual.length === 0) return null;
  const automatic = new Set(result.automatic ?? []);
  const own = plan.actions.filter((action) => automatic.has(action.id));
  const script = plan.actions.filter((action) => !automatic.has(action.id));
  const steps = (list: typeof plan.actions) => (
    <ul className="steps">
      {list.map((action) => (
        <li key={action.id}>
          <strong>{action.title}</strong>
          {action.requiresAdmin ? <span className="tag warn">needs admin</span> : null}
          <div className="quiet">{action.description}</div>
        </li>
      ))}
    </ul>
  );
  return (
    <section className="block">
      <h2>Putting it back</h2>
      <p className="quiet">
        A plan only. The dashboard never changes your machine. Review it, then apply it from a terminal, where
        Envidence asks you to confirm and saves a snapshot first.
      </p>
      {own.length > 0 ? (
        <>
          <h3>Envidence can do these</h3>
          {steps(own)}
        </>
      ) : null}
      {script.length > 0 ? (
        <>
          <h3>In the script, for you to review and run</h3>
          {steps(script)}
        </>
      ) : null}
      {plan.manual.length > 0 ? (
        <>
          <h3>By hand</h3>
          <ul className="steps">
            {plan.manual.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </>
      ) : null}
      <Command text={`evd restore --case ${props.caseId}\nevd restore --case ${props.caseId} --apply`} />
    </section>
  );
}

/* ---------------------------------------------------------- runs, snaps */

function RunsPage(props: { runs: RunSummary[] }): ReactElement {
  return (
    <>
      <PageHead title="Runs">
        <p className="lede">
          Commands you ran through <code>evd run</code>. Passing runs matter too: the last one becomes the
          reference for the next failure of the same command.
        </p>
      </PageHead>
      {props.runs.length === 0 ? (
        <Empty title="No runs yet">
          <Command text="evd run -- npm test" />
        </Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Command</th>
                <th>Result</th>
                <th>Took</th>
                <th>When</th>
                <th>Failure</th>
              </tr>
            </thead>
            <tbody>
              {props.runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <code>{truncate(run.command, 70)}</code>
                    <div className="sub">{shortPath(run.cwd)}</div>
                  </td>
                  <td>
                    {run.exitCode === 0 ? (
                      <span className="good">passed</span>
                    ) : (
                      <span className="bad">exit {run.exitCode ?? run.signal ?? "?"}</span>
                    )}
                  </td>
                  <td>{formatDuration(run.durationMs)}</td>
                  <td title={formatDate(run.startedAt)}>{ago(run.startedAt)}</td>
                  <td>{run.caseId ? <a href={`#/cases/${run.caseId}`}>{run.caseId}</a> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function SnapshotsPage(props: { boot: Bootstrap }): ReactElement {
  const goodIds = new Set(props.boot.baselines.filter((item) => item.active).map((item) => item.snapshotId));
  return (
    <>
      <PageHead title="Snapshots">
        <p className="lede">
          Everything Envidence has read from this machine. Compare any two in a terminal with{" "}
          <code>evd diff &lt;a&gt; &lt;b&gt;</code>.
        </p>
      </PageHead>
      {props.boot.snapshots.length === 0 ? (
        <Empty title="No snapshots yet">
          <Command text="evd init" />
        </Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Snapshot</th>
                <th>Why</th>
                <th>Kind</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {props.boot.snapshots.map((snapshot) => (
                <tr key={snapshot.id}>
                  <td>
                    <a href={`#/snapshots/${snapshot.id}`}>
                      <code>{snapshot.id}</code>
                    </a>
                    {goodIds.has(snapshot.id) ? <span className="tag good-tag">good</span> : null}
                    {snapshot.pinned ? <span className="tag">pinned</span> : null}
                  </td>
                  <td>{snapshot.label ?? triggerName(snapshot.trigger)}</td>
                  <td>{snapshot.profile === "full" ? "full" : "quick"}</td>
                  <td title={formatDate(snapshot.createdAt)}>{ago(snapshot.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function SnapshotPage(props: { id: string }): ReactElement {
  const [detail, setDetail] = useState<SnapshotDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setDetail(null);
    api<SnapshotDetail>(`/api/snapshots/${encodeURIComponent(props.id)}`)
      .then((value) => live && setDetail(value))
      .catch((caught) => live && setError(errorMessage(caught)));
    return () => {
      live = false;
    };
  }, [props.id]);
  if (error) return <ErrorBox title={`Could not open ${props.id}`} message={error} />;
  if (!detail) return <Loading label={`Opening ${props.id}`} />;
  const { meta } = detail;
  const machine = machineOnly(detail.changes);
  const terminal = terminalOnly(detail.changes);
  return (
    <>
      <PageHead
        kicker={
          <>
            <a href="#/snapshots">Snapshots</a> / <code>{meta.id}</code>
          </>
        }
        title={meta.label ?? triggerName(meta.trigger)}
      >
        <dl className="facts">
          <dt>Taken</dt>
          <dd>
            {formatDate(meta.createdAt)} ({ago(meta.createdAt)})
          </dd>
          <dt>Kind</dt>
          <dd>{meta.profile === "full" ? "full" : "quick"}</dd>
          {detail.shell ? (
            <>
              <dt>Terminal</dt>
              <dd>{detail.shell}</dd>
            </>
          ) : null}
          <dt>Contents</dt>
          <dd>
            {detail.inventory.tools} tools, {detail.inventory.packages} packages, {detail.inventory.configs}{" "}
            config files, {detail.inventory.listeners} open ports
            {detail.inventory.services > 0 ? `, ${detail.inventory.services} services` : ""}
          </dd>
          <dt>Fingerprint</dt>
          <dd>
            <code>{detail.fingerprint}</code>
          </dd>
        </dl>
      </PageHead>
      <section className="block">
        <h2>Compared with the one before</h2>
        {!detail.previous ? (
          <p className="quiet">This is the first snapshot.</p>
        ) : (
          <>
            <p className="quiet">
              <SnapshotLink meta={detail.previous} />, {formatDate(detail.previous.createdAt)}.
            </p>
            {machine.length === 0 ? (
              <p className="quiet">No machine differences.</p>
            ) : (
              <ChangeList changes={machine} />
            )}
            {terminal.length > 0 ? (
              <>
                <h3>Only in the terminal</h3>
                <ChangeList changes={terminal} />
              </>
            ) : null}
            <NotComparedNote items={detail.notCompared ?? []} />
          </>
        )}
      </section>
      {detail.warnings.length > 0 ? (
        <section className="block">
          <h2>Collector notes</h2>
          <ul className="steps">
            {detail.warnings.map((warning) => (
              <li key={`${warning.collector}:${warning.message}`}>
                <strong>{warning.collector}</strong>: {warning.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/* --------------------------------------------------------------- settings */

function SettingsPage(props: { boot: Bootstrap }): ReactElement {
  const { store } = props.boot;
  const rows = flatten(store.config as unknown as JsonValue);
  return (
    <>
      <PageHead title="Settings">
        <p className="lede">
          Read only. Change a value with <code>evd config set &lt;key&gt; &lt;value&gt;</code>.
        </p>
      </PageHead>
      <section className="block">
        <h2>Store</h2>
        <dl className="facts">
          <dt>Folder</dt>
          <dd>
            <code>{store.home}</code>
          </dd>
          <dt>Contents</dt>
          <dd>
            {plural(store.stats.snapshots, "snapshot")}, {plural(store.stats.runs, "run")},{" "}
            {plural(store.stats.cases, "failure")}, {formatBytes(store.stats.bytes)}
          </dd>
        </dl>
        <p className="quiet small">
          Clean up old snapshots with <code>evd gc</code>. It shows what it would delete first.
        </p>
      </section>
      <section className="block">
        <h2>Configuration</h2>
        <div className="table-wrap">
          <table>
            <tbody>
              {rows.map(([key, value]) => (
                <tr key={key}>
                  <td>
                    <code>{key}</code>
                  </td>
                  <td>
                    <code>{value}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/* ------------------------------------------------------------- pieces */

function PageHead(props: {
  title: string;
  kicker?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}): ReactElement {
  return (
    <header className="page-head">
      {props.kicker ? <p className="kicker">{props.kicker}</p> : null}
      <div className="title-row">
        <h1>{props.title}</h1>
        {props.actions}
      </div>
      {props.children}
    </header>
  );
}

function ChangeList(props: { changes: Change[] }): ReactElement {
  const [limit, setLimit] = useState(40);
  const shown = props.changes.slice(0, limit);
  const rest = props.changes.length - shown.length;
  return (
    <>
      <ul className="diff">
        {shown.map((change) => {
          const mark = changeMark(change);
          return (
            <li key={`${change.signature}:${change.path}`} className={mark.kind}>
              <span className="gutter" title={mark.label}>
                {mark.symbol}
              </span>
              <div>
                <div className="what">
                  {change.label} <span className="cat">{change.category}</span>
                </div>
                <div className="vals">{truncate(change.summary, 300)}</div>
              </div>
            </li>
          );
        })}
      </ul>
      {rest > 0 ? (
        <button type="button" className="button more" onClick={() => setLimit((value) => value + 200)}>
          Show {Math.min(rest, 200)} more of {rest}
        </button>
      ) : null}
    </>
  );
}

type Group = "machine" | "terminal" | "background" | "all";

function AllChanges(props: { changes: Change[]; during: Change[] }): ReactElement | null {
  const [group, setGroup] = useState<Group>("machine");
  const [category, setCategory] = useState("");
  const duringSet = useMemo(() => new Set(props.during.map((change) => change.signature)), [props.during]);
  const categories = useMemo(
    () => [...new Set(props.changes.map((change) => change.category))].sort(),
    [props.changes],
  );
  if (props.changes.length === 0) return null;
  const groupOf = (change: Change): Group =>
    change.volatile ? "background" : change.scope === "session" ? "terminal" : "machine";
  const shown = props.changes.filter(
    (change) => (group === "all" || groupOf(change) === group) && (!category || change.category === category),
  );
  const background = props.changes.filter((change) => change.volatile).length;
  const labels: Record<Group, string> = {
    machine: "Machine",
    terminal: "This terminal",
    background: "Background",
    all: "All",
  };
  return (
    <section className="block">
      <h2>Everything recorded</h2>
      <p className="quiet">
        {plural(props.changes.length, "difference")} in total, {plural(background, "background change")} among
        them (ports, clocks, editor variables).
      </p>
      <div className="filters">
        {(Object.keys(labels) as Group[]).map((key) => (
          <button key={key} type="button" aria-pressed={group === key} onClick={() => setGroup(key)}>
            {labels[key]}
          </button>
        ))}
        <select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {categories.map((item) => (
            <option key={item}>{item}</option>
          ))}
        </select>
      </div>
      {shown.length === 0 ? (
        <p className="quiet">Nothing matches this filter.</p>
      ) : (
        <div className="table-wrap">
          <table className="changes">
            <thead>
              <tr>
                <th>
                  <span className="sr-only">Kind</span>
                </th>
                <th>Change</th>
                <th>When</th>
                <th>Before</th>
                <th>After</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((change) => {
                const mark = changeMark(change);
                return (
                  <tr key={`${change.signature}:${change.path}`} className={mark.kind}>
                    <td className="gutter" title={mark.label}>
                      {mark.symbol}
                    </td>
                    <td>
                      {change.label}
                      <div className="sub mono">{change.path}</div>
                    </td>
                    <td>{duringSet.has(change.signature) ? "while it ran" : "before"}</td>
                    <td className="v">
                      <Value value={change.before} />
                    </td>
                    <td className="v">
                      <Value value={change.after} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function NotComparedNote(props: { items: NotCompared[] }): ReactElement | null {
  if (props.items.length === 0) return null;
  const reasons = [...new Set(props.items.map((item) => item.reason))];
  return (
    <p className="note">
      <strong>Not compared:</strong> {props.items.map((item) => item.label).join(", ")}.{" "}
      {capitalize(reasons.join("; "))}.
    </p>
  );
}

function SnapshotLink(props: { meta: { id: string; label?: string | null } }): ReactElement {
  return (
    <a href={`#/snapshots/${props.meta.id}`}>
      <code>{props.meta.id}</code>
      {props.meta.label ? ` "${truncate(props.meta.label, 40)}"` : ""}
    </a>
  );
}

function Value(props: { value: JsonValue | undefined }): ReactElement {
  const { value } = props;
  if (value === null || value === undefined) return <span className="none">none</span>;
  if (typeof value === "object" && !Array.isArray(value) && value.secret === true) {
    return <span className="none">hidden value</span>;
  }
  return <code>{truncate(typeof value === "string" ? value : JSON.stringify(value), 240)}</code>;
}

function Command(props: { text: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="command">
      <pre>{props.text}</pre>
      <button type="button" onClick={() => void copy()}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Empty(props: { title: string; children?: ReactNode }): ReactElement {
  return (
    <div className="empty">
      <h2>{props.title}</h2>
      {props.children}
    </div>
  );
}

function Loading(props: { label: string }): ReactElement {
  return (
    <p className="loading" role="status">
      {props.label}
    </p>
  );
}

function ErrorBox(props: { title: string; message: string; children?: ReactNode }): ReactElement {
  return (
    <div className="error-box" role="alert">
      <strong>{props.title}</strong>
      <p>{props.message}</p>
      {props.children}
    </div>
  );
}

/* ------------------------------------------------------------- theme */

type ThemeValue = "system" | "light" | "dark";
type ThemeControl = { value: ThemeValue; set: (value: ThemeValue) => void };

function useTheme(): ThemeControl {
  const [value, setValue] = useState<ThemeValue>(() => {
    const saved = localStorage.getItem("envidence-theme");
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  useEffect(() => {
    const root = document.documentElement;
    if (value === "system") {
      delete root.dataset.theme;
      localStorage.removeItem("envidence-theme");
    } else {
      root.dataset.theme = value;
      localStorage.setItem("envidence-theme", value);
    }
  }, [value]);
  return { value, set: setValue };
}

/* ----------------------------------------------------------- helpers */

function machineOnly(changes: Change[]): Change[] {
  return changes.filter((change) => !change.volatile && change.scope !== "session");
}

function terminalOnly(changes: Change[]): Change[] {
  return changes.filter((change) => !change.volatile && change.scope === "session");
}

function changeMark(change: Change): { symbol: string; kind: string; label: string } {
  if (change.kind === "added") return { symbol: "+", kind: "add", label: "added" };
  if (change.kind === "removed") return { symbol: "-", kind: "remove", label: "removed" };
  return { symbol: "~", kind: "change", label: "changed" };
}

const REFERENCE_NAMES: Record<string, string> = {
  "last-success": "the last passing run of this command",
  saved: "your last save",
  baseline: "the snapshot you tagged good",
  latest: "the snapshot before this run",
};

function referenceName(source: string): string {
  return REFERENCE_NAMES[source] ?? "the snapshot before this run";
}

function caseSummary(detail: CaseDetail, during: number, since: number): string {
  const exit = detail.run.exitCode === null ? "stopped" : `exited with ${detail.run.exitCode}`;
  const first = `${truncate(detail.run.command, 60)} ${exit} after ${formatDuration(detail.run.durationMs)}.`;
  if (during === 0 && since === 0) {
    return `${first} Nothing on the machine changed while it ran or since ${referenceName(detail.referenceSource)}, so the cause is more likely in the project itself.`;
  }
  const parts: string[] = [];
  if (during > 0) parts.push(`${plural(during, "thing")} changed on the machine while it ran`);
  if (since > 0) {
    parts.push(
      `${plural(since, "thing")} ${since === 1 ? "was" : "were"} already different from ${referenceName(detail.referenceSource)}`,
    );
  }
  return `${first} ${capitalize(parts.join(", and "))}.`;
}

const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function pickErrorLine(tail: string | null): string | null {
  if (!tail) return null;
  const lines = tail
    .replace(ANSI_SGR, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  return truncate(
    lines.find((line) => /error|exception|failed|fatal|TS\d+/i.test(line)) ?? lines[lines.length - 1] ?? "",
    300,
  );
}

function triggerName(trigger: string): string {
  const names: Record<string, string> = {
    manual: "Saved by hand",
    auto: "Saved by the shell hook",
    baseline: "First save",
    schedule: "Scheduled save",
    watch: "Around a run",
    agent: "Saved by an agent",
    demo: "Demo data",
    pre_rollback: "Before a restore",
    status: "Status check",
  };
  return names[trigger] ?? trigger;
}

function flatten(value: JsonValue, prefix = ""): Array<[string, string]> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([key, child]) =>
      flatten(child as JsonValue, prefix ? `${prefix}.${key}` : key),
    );
  }
  return [[prefix, Array.isArray(value) ? value.join(", ") || "none" : String(value)]];
}

function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const [first, second] = parts;
  if (first === "cases" && second) return { page: "case", id: second };
  if (first === "cases") return { page: "cases" };
  if (first === "runs") return { page: "runs" };
  if (first === "snapshots" && second) return { page: "snapshot", id: second };
  if (first === "snapshots") return { page: "snapshots" };
  if (first === "settings") return { page: "settings" };
  return { page: "status" };
}

function routeTitle(route: Route): string {
  switch (route.page) {
    case "status":
      return "Status";
    case "cases":
      return "Failures";
    case "case":
      return route.id;
    case "runs":
      return "Runs";
    case "snapshots":
      return "Snapshots";
    case "snapshot":
      return route.id;
    case "settings":
      return "Settings";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function truncate(input: string, max: number): string {
  return input.length <= max ? input : `${input.slice(0, max - 3)}...`;
}

function shortPath(input: string): string {
  const parts = input.split(/[\\/]/).filter(Boolean);
  return parts.length <= 3 ? input : `.../${parts.slice(-2).join("/")}`;
}

function ago(timestamp: number): string {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  const days = Math.round(hours / 24);
  if (days < 45) return `${plural(days, "day")} ago`;
  return formatDate(timestamp);
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
