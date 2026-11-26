import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/core/config.js";
import { compareSnapshots, explainWindow } from "../src/core/diff.js";
import { coverageOf } from "../src/core/facts.js";
import { comparePortable, toPortable } from "../src/core/portable.js";
import { machineChanges, sessionChanges } from "../src/core/run.js";
import { Store } from "../src/core/store.js";
import type { Coverage, Snapshot } from "../src/core/types.js";

const FULL: Coverage = {
  basic: "ok",
  env: "ok",
  tools: "ok",
  listeners: "ok",
  project: "ok",
  configs: "ok",
  hosts: "ok",
  "packages.npm": "ok",
  "packages.pip": "ok",
  "packages.cargo": "ok",
  "packages.dotnet": "ok",
  "packages.vscode": "ok",
  services: "ok",
  startup: "ok",
  tasks: "ok",
  programs: "ok",
  hotfixes: "ok",
  "time.ntp": "ok",
  wsl: "ok",
};

const FAST: Coverage = {
  ...FULL,
  "packages.cargo": "skipped",
  "packages.dotnet": "skipped",
  "packages.vscode": "skipped",
  services: "skipped",
  startup: "skipped",
  tasks: "skipped",
  programs: "skipped",
  hotfixes: "skipped",
  "time.ntp": "skipped",
  wsl: "skipped",
};

let counter = 0;

function snap(overrides: Partial<Snapshot> = {}): Snapshot {
  counter += 1;
  const profile = overrides.profile ?? "fast";
  return {
    schemaVersion: 1,
    id: `SNAP-T${String(counter).padStart(7, "0")}`,
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, counter)).toISOString(),
    trigger: "manual",
    profile,
    host: {
      os: "Windows 11",
      version: "10.0.26100",
      build: "26100",
      arch: "x64",
      hostname: "box",
      username: "dev",
      timezone: "UTC",
      uptimeSec: 1,
      bootTime: "",
      clockUtc: "",
    },
    env: { user: { EDITOR: { value: "code" } }, machine: {}, effective: { EDITOR: { value: "code" } } },
    path: {
      user: ["C:\\Users\\dev\\AppData\\Roaming\\npm"],
      machine: ["C:\\Program Files\\nodejs"],
      effective: ["C:\\Program Files\\nodejs", "C:\\Users\\dev\\AppData\\Roaming\\npm"],
      duplicates: [],
      missing: [],
    },
    tools: {
      node: {
        name: "node",
        paths: ["C:\\Program Files\\nodejs\\node.exe"],
        resolvedPath: "C:\\Program Files\\nodejs\\node.exe",
        version: "24.16.0",
        versionSource: "exec",
      },
    },
    packages: [{ manager: "npm", name: "typescript", version: "7.0.2", scope: "global" }],
    services: [],
    startup: [],
    tasks: [],
    listeners: [],
    programs: [],
    hotfixes: [],
    network: { proxies: {}, dnsServers: [], hostsHash: "abc" },
    configs: [],
    shell: { current: "7.5", profiles: [], host: "Windows Terminal" },
    time: { utc: "", timezone: "UTC" },
    disks: [],
    wsl: [],
    project: null,
    warnings: [],
    coverage: profile === "full" ? FULL : FAST,
    ...overrides,
  };
}

const VSCODE = Array.from({ length: 40 }, (_, index) => ({
  manager: "vscode" as const,
  name: `publisher.extension-${index}`,
  version: "1.0.0",
  scope: "user",
}));

const config = defaultConfig();

describe("coverage-aware diff", () => {
  it("does not report extensions as removed when a fast snapshot follows a full one", () => {
    const full = snap({
      profile: "full",
      packages: [{ manager: "npm", name: "typescript", version: "7.0.2", scope: "global" }, ...VSCODE],
      services: [{ name: "Docker", displayName: "Docker", state: "Running", startMode: "Auto" }],
    });
    const fast = snap({ profile: "fast" });
    const result = compareSnapshots(full, fast, { config });
    expect(result.changes.filter((change) => change.category === "packages")).toHaveLength(0);
    expect(result.changes.filter((change) => change.category === "services")).toHaveLength(0);
    expect(result.notCompared.map((item) => item.label)).toContain("VS Code extensions");
  });

  it("does not report packages as removed when a collector failed", () => {
    const before = snap();
    const after = snap({ packages: [], coverage: { ...FAST, "packages.npm": "failed" } });
    const result = compareSnapshots(before, after, { config });
    expect(result.changes).toHaveLength(0);
    expect(result.notCompared[0]?.reason).toContain("failed");
  });

  it("still reports a real global package change", () => {
    const before = snap();
    const after = snap({
      packages: [{ manager: "npm", name: "typescript", version: "7.1.0", scope: "global" }],
    });
    const changes = machineChanges(compareSnapshots(before, after, { config }).changes);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.summary).toBe("7.0.2 -> 7.1.0");
  });

  it("infers coverage for 1.0 snapshots without the field", () => {
    const legacy = snap({ profile: "fast", coverage: undefined });
    expect(coverageOf(legacy)["packages.vscode"]).toBe("skipped");
    expect(coverageOf(legacy).services).toBe("skipped");
  });
});

describe("terminal versus machine", () => {
  it("files editor variables and a different PATH under this terminal, not the machine", () => {
    const before = snap({ shell: { current: "7.5", profiles: [], host: "Windows Terminal" } });
    const after = snap({
      env: {
        user: { EDITOR: { value: "code" } },
        machine: {},
        effective: {
          EDITOR: { value: "code" },
          VSCODE_GIT_IPC_HANDLE: { value: "\\\\.\\pipe\\x" },
          TERM_PROGRAM: { value: "vscode" },
          COPILOT_DEBUG_NONCE: { value: "1234" },
          CLAUDE_CODE_SSE_PORT: { value: "41613" },
        },
      },
      path: {
        ...before.path,
        effective: [...before.path.effective, "C:\\Code\\bin\\copilot-shim"],
      },
      shell: { current: "7.5", profiles: [], host: "VS Code" },
    });
    const changes = compareSnapshots(before, after, { config }).changes;
    expect(machineChanges(changes)).toHaveLength(0);
    expect(sessionChanges(changes).map((change) => change.label)).toEqual(["Effective PATH entry added"]);
    expect(changes.filter((change) => change.volatile)).toHaveLength(4);
  });

  it("treats a tool upgraded in place as a machine change", () => {
    const before = snap();
    const after = snap({ tools: { node: { ...before.tools.node!, version: "24.22.1" } } });
    const changes = compareSnapshots(before, after, { config }).changes;
    expect(machineChanges(changes).map((change) => change.path)).toEqual(["node.version"]);
  });

  it("treats a tool that resolves somewhere else, with PATH unchanged, as this terminal", () => {
    const before = snap();
    const after = snap({
      tools: {
        node: {
          ...before.tools.node!,
          resolvedPath: "C:\\nvm\\v22\\node.exe",
          version: "22.1.0",
        },
      },
    });
    const changes = compareSnapshots(before, after, { config }).changes;
    expect(machineChanges(changes)).toHaveLength(0);
    expect(sessionChanges(changes)).toHaveLength(2);
  });

  it("does not list a user env var twice", () => {
    const before = snap();
    const after = snap({
      env: { user: { EDITOR: { value: "vim" } }, machine: {}, effective: { EDITOR: { value: "vim" } } },
    });
    const changes = compareSnapshots(before, after, { config }).changes;
    expect(changes.map((change) => change.path)).toEqual(["user.EDITOR"]);
  });

  it("ignores Envidence's own dashboard port", () => {
    const before = snap();
    const after = snap({
      listeners: [
        { protocol: "tcp", address: "127.0.0.1", port: config.ui.port, pid: 1, processName: "node.exe" },
      ],
    });
    expect(compareSnapshots(before, after, { config }).changes).toHaveLength(0);
  });
});

describe("run windows", () => {
  it("keeps changes during the run apart from older drift", () => {
    const reference = snap();
    const pre = snap({ tools: { node: { ...reference.tools.node!, version: "24.22.1" } } });
    const post = snap({
      tools: pre.tools,
      packages: [...pre.packages, { manager: "npm", name: "left-pad", version: "1.3.0", scope: "global" }],
    });
    const window = explainWindow(reference, pre, post, { config });
    expect(window.during.map((change) => change.path)).toEqual(["npm.left-pad"]);
    expect(window.since.map((change) => change.path)).toEqual(["node.version"]);
  });

  it("reproduces the October 2026 case without fake removals", () => {
    // Shape of the first real bug report: full baseline, fast run snapshots, and the
    // run started from a different terminal than the baseline.
    const reference = snap({ profile: "full", packages: [...snap().packages, ...VSCODE] });
    const pre = snap({
      profile: "fast",
      env: {
        user: { EDITOR: { value: "code" } },
        machine: {},
        effective: { EDITOR: { value: "code" }, CLAUDE_CODE_SSE_PORT: { value: "41613" } },
      },
      shell: { current: "7.5", profiles: [], host: "VS Code" },
    });
    const post = snap({ profile: "fast", env: pre.env, shell: pre.shell });
    const window = explainWindow(reference, pre, post, { config });
    expect(window.during).toHaveLength(0);
    expect(machineChanges(window.since)).toHaveLength(0);
    expect(window.notCompared.some((item) => item.source === "packages.vscode")).toBe(true);
  });
});

describe("reference choice", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("prefers your newest save over an older good tag", () => {
    mkdirSync(path.join(process.cwd(), ".envidence"), { recursive: true });
    const root = mkdtempSync(path.join(process.cwd(), ".envidence", "vitest-ref-"));
    roots.push(root);
    const store = new Store(root);
    try {
      const good = snap({ createdAt: new Date(Date.now() - 3_600_000).toISOString() });
      const saved = snap({ createdAt: new Date(Date.now() - 60_000).toISOString() });
      store.saveSnapshot(good);
      store.saveSnapshot(saved);
      store.setBaseline(good.id, "good");
      const reference = store.findReference(null, "CMD-X");
      expect(reference.snapshotId).toBe(saved.id);
      expect(reference.source).toBe("saved");
      expect(store.getSnapshot("good").id).toBe(good.id);
      expect(store.getSnapshot("last").id).toBe(saved.id);
      expect(store.getSnapshot("prev").id).toBe(good.id);
    } finally {
      store.close();
    }
  });
});

describe("export and compare", () => {
  it("leaves out paths and user names and compares only what both sides collected", () => {
    const mine = snap({
      env: {
        user: { JAVA_HOME: { value: "C:\\Users\\dev\\jdk" }, API_TOKEN: { secret: true, hash: "h" } },
        machine: {},
        effective: {},
      },
    });
    const theirs = snap({
      profile: "full",
      packages: [{ manager: "npm", name: "typescript", version: "6.0.0", scope: "global" }, ...VSCODE],
      env: { user: { JAVA_HOME: { value: "C:\\Users\\dev\\jdk" } }, machine: {}, effective: {} },
    });
    const a = toPortable(mine, "test");
    const b = toPortable(theirs, "test");
    const text = JSON.stringify(a);
    expect(text).not.toContain("C:\\\\Users");
    expect(text).not.toContain("box");
    const differences = comparePortable(a, b);
    const keys = differences.map((item) => item.key);
    expect(keys).toContain("pkg:npm:typescript");
    expect(keys).toContain("env:user:API_TOKEN");
    expect(keys).not.toContain("env:user:JAVA_HOME");
    expect(keys.some((key) => key.startsWith("pkg:vscode"))).toBe(false);
  });
});
