import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeEnvironmentAdapter, RealEnvironmentAdapter } from "../src/core/adapters.js";
import { ensureConfig } from "../src/core/config.js";
import { DEMO_CASE_ID, DEMO_POST_SNAPSHOT, seedDemo } from "../src/core/demo.js";
import {
  applyRollbackPlan,
  buildRollbackPlan,
  canApplyAutomatically,
  generateRollbackScript,
  invertRollbackPlan,
  isUndoPlan,
  preflightPlan,
} from "../src/core/rollback.js";
import { Store } from "../src/core/store.js";
import type { RollbackAction, RollbackPlan, Snapshot } from "../src/core/types.js";
import { sha256 } from "../src/core/util.js";

const roots: string[] = [];

function makeRoot(): string {
  mkdirSync(path.join(process.cwd(), ".envidence"), { recursive: true });
  const root = mkdtempSync(path.join(process.cwd(), ".envidence", "vitest-rollback-"));
  roots.push(root);
  return root;
}

function seededStore(): { root: string; home: string; store: Store } {
  const root = makeRoot();
  const seed = seedDemo(root, { reset: true });
  const store = new Store(seed.home);
  ensureConfig(seed.home);
  return { root, home: seed.home, store };
}

function initializeFake(adapter: FakeEnvironmentAdapter, snapshot: Snapshot): void {
  adapter.paths.set("user", [...snapshot.path.user]);
  adapter.paths.set("machine", [...snapshot.path.machine]);
  for (const pkg of snapshot.packages) {
    adapter.packages.set(`${pkg.manager}:${pkg.name}`, pkg.version);
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("rollback planner", () => {
  it("plans PATH and TypeScript restoration for the demo case", () => {
    const { home, store } = seededStore();
    try {
      const plan = buildRollbackPlan(store, ensureConfig(home), { caseRef: DEMO_CASE_ID });
      expect(plan.caseId).toBe(DEMO_CASE_ID);
      expect(plan.targetSnapshot).toBe("SNAP-11A00001");
      expect(plan.currentSnapshot).toBe(DEMO_POST_SNAPSHOT);
      expect(plan.actions.map((action) => action.type)).toEqual(["path.set", "npm.install"]);
      expect(plan.actions[0]?.reversible).toBe(true);
      expect(plan.actions[1]?.payload.to).toBe("5.9.2");

      const script = generateRollbackScript(plan, store, "powershell");
      expect(script).toContain("npm install -g 'typescript@5.9.2'");
      expect(script).toContain("[Environment]::SetEnvironmentVariable('Path'");
    } finally {
      store.close();
    }
  });

  it("applies and inverts automatically with the fake adapter", async () => {
    const { home, store } = seededStore();
    try {
      const config = ensureConfig(home);
      const plan = buildRollbackPlan(store, config, { caseRef: DEMO_CASE_ID });
      const current = store.getSnapshot(DEMO_POST_SNAPSHOT);
      const target = store.getSnapshot("SNAP-11A00001");
      const adapter = new FakeEnvironmentAdapter();
      initializeFake(adapter, current);

      expect(await preflightPlan(plan, adapter)).toEqual([]);
      const applied = await applyRollbackPlan(plan, adapter);
      expect(applied.status).toBe("applied");
      expect(adapter.calls).toContain("setPath:user");
      expect(adapter.calls).toContain("install:npm:typescript@5.9.2");
      expect(await adapter.getPath("user")).toEqual(target.path.user);
      expect(await adapter.getPackageVersion("npm", "typescript")).toBe("5.9.2");

      const inverse = invertRollbackPlan(plan);
      expect(await preflightPlan(inverse, adapter)).toEqual([]);
      const undone = await applyRollbackPlan(inverse, adapter);
      expect(undone.status).toBe("applied");
      expect(await adapter.getPath("user")).toEqual(current.path.user);
      expect(await adapter.getPackageVersion("npm", "typescript")).toBe("6.0.0-dev");
    } finally {
      store.close();
    }
  });

  it("refuses an apply when the current state drifted", async () => {
    const { home, store } = seededStore();
    try {
      const plan = buildRollbackPlan(store, ensureConfig(home), { caseRef: DEMO_CASE_ID });
      const current = store.getSnapshot(DEMO_POST_SNAPSHOT);
      const adapter = new FakeEnvironmentAdapter();
      initializeFake(adapter, current);
      adapter.packages.set("npm:typescript", "7.0.0");

      const conflicts = await preflightPlan(plan, adapter);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.actionId).toBe("ACT-02");
      expect(adapter.calls).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("restores and undoes a config file inside the sandbox", async () => {
    const { root, home, store } = seededStore();
    try {
      const config = ensureConfig(home);
      const base = store.getSnapshot(DEMO_POST_SNAPSHOT);
      const file = path.join(root, "sandbox", ".npmrc");
      mkdirSync(path.dirname(file), { recursive: true });
      const before = "registry=https://registry.npmjs.org/\n";
      const after = "registry=https://registry.example.test/\n";
      writeFileSync(file, after, "utf8");

      const target = cloneSnapshot(
        base,
        "SNAP-TESTCFG1",
        Date.now() - 3_600_000,
        {
          path: file,
          content: before,
        },
        store,
      );
      const current = cloneSnapshot(
        base,
        "SNAP-TESTCFG2",
        Date.now() - 1_000,
        {
          path: file,
          content: after,
        },
        store,
      );
      store.saveSnapshot(target);
      store.saveSnapshot(current);

      const plan = buildRollbackPlan(store, config, {
        toRef: target.id,
        only: ["configs"],
      });
      expect(plan.currentSnapshot).toBe(current.id);
      expect(plan.actions).toHaveLength(1);
      expect(plan.actions[0]?.type).toBe("config.restore");

      const adapter = new RealEnvironmentAdapter(store);
      expect(await preflightPlan(plan, adapter)).toEqual([]);
      const applied = await applyRollbackPlan(plan, adapter, { home: root });
      expect(applied.status).toBe("applied");
      expect(readFileSync(file, "utf8")).toBe(before);

      const inverse = invertRollbackPlan(plan);
      expect(await preflightPlan(inverse, adapter)).toEqual([]);
      const undone = await applyRollbackPlan(inverse, adapter, { home: root });
      expect(undone.status).toBe("applied");
      expect(readFileSync(file, "utf8")).toBe(after);
    } finally {
      store.close();
    }
  });
});

describe("restore stays in user scope", () => {
  const action = (type: RollbackAction["type"], payload: Record<string, unknown>, requiresAdmin = false) =>
    ({
      id: "ACT-01",
      type,
      title: type,
      category: "env",
      requiresAdmin,
      reversible: true,
      payload,
    }) as unknown as RollbackAction;

  it("allows user env, user PATH, npm and VS Code changes", () => {
    expect(canApplyAutomatically(action("env.set", { scope: "user", name: "X" })).ok).toBe(true);
    expect(canApplyAutomatically(action("path.set", { scope: "user" })).ok).toBe(true);
    expect(canApplyAutomatically(action("npm.install", { name: "typescript" })).ok).toBe(true);
    expect(canApplyAutomatically(action("vscode.uninstall", { name: "a.b" })).ok).toBe(true);
  });

  it("refuses machine scope, admin rights and system services", () => {
    expect(canApplyAutomatically(action("env.set", { scope: "machine", name: "X" })).ok).toBe(false);
    expect(canApplyAutomatically(action("path.set", { scope: "machine" })).ok).toBe(false);
    expect(canApplyAutomatically(action("npm.install", { name: "x" }, true)).ok).toBe(false);
    expect(canApplyAutomatically(action("service.set", { name: "x" })).ok).toBe(false);
  });

  it("only restores config files inside the home folder", () => {
    const home = path.resolve("/home/dev");
    const inside = action("config.restore", { scope: "user", path: path.join(home, ".npmrc") });
    const outside = action("config.restore", { scope: "user", path: path.resolve("/etc/hosts") });
    const sneaky = action("config.restore", {
      scope: "user",
      path: path.join(home, "..", "other", ".npmrc"),
    });
    expect(canApplyAutomatically(inside, home).ok).toBe(true);
    expect(canApplyAutomatically(outside, home).ok).toBe(false);
    expect(canApplyAutomatically(sneaky, home).ok).toBe(false);
  });

  it("skips a machine-wide step during apply and touches nothing", async () => {
    const adapter = new FakeEnvironmentAdapter();
    adapter.paths.set("machine", ["C:\\old"]);
    const plan = {
      id: "RB-TEST",
      createdAt: Date.now(),
      caseId: null,
      runId: null,
      targetSnapshot: null,
      currentSnapshot: null,
      actions: [action("path.set", { scope: "machine", from: ["C:\\old"], to: ["C:\\new"] })],
      manual: [],
    } as unknown as RollbackPlan;
    const result = await applyRollbackPlan(plan, adapter);
    expect(result.log[0]?.status).toBe("skipped");
    expect(adapter.calls).toEqual([]);
    expect(await adapter.getPath("machine")).toEqual(["C:\\old"]);
  });
});

function cloneSnapshot(
  base: Snapshot,
  id: string,
  createdAt: number,
  configChange: { path: string; content: string },
  store: Store,
): Snapshot {
  const blob = store.putBlob(configChange.content).hash;
  return {
    ...base,
    id,
    createdAt: new Date(createdAt).toISOString(),
    label: id,
    trigger: "manual",
    configs: [
      ...base.configs.filter((entry) => entry.path !== configChange.path),
      {
        path: configChange.path,
        scope: "user",
        hash: sha256(configChange.content),
        size: Buffer.byteLength(configChange.content),
        blob,
        redacted: false,
        restorable: true,
        missing: false,
      },
    ],
  };
}

describe("undo plans", () => {
  const plan: RollbackPlan = {
    id: "RB-TEST",
    createdAt: 0,
    caseId: null,
    runId: null,
    targetSnapshot: "SNAP-A",
    currentSnapshot: "SNAP-B",
    actions: [],
    manual: [],
    warnings: [],
  };

  it("point back at the restore they reverse, and are not picked up by a later undo", () => {
    const inverse = invertRollbackPlan(plan);
    expect(inverse.undoOf).toBe("RB-TEST");
    expect(inverse.manual).toEqual([]);
    expect(isUndoPlan(inverse)).toBe(true);
    expect(isUndoPlan(plan)).toBe(false);
    expect(
      isUndoPlan({
        ...plan,
        warnings: ["Inverse of rollback RB-OLD. Preconditions are checked before apply."],
      }),
    ).toBe(true);
  });
});

describe("empty env vars", () => {
  const unsetPlan: RollbackPlan = {
    id: "RB-EMPTY",
    createdAt: 0,
    caseId: null,
    runId: null,
    targetSnapshot: "SNAP-A",
    currentSnapshot: "SNAP-B",
    actions: [
      {
        id: "ACT-01",
        type: "env.unset",
        title: "Unset user environment variable DEMO_EMPTY",
        description: "",
        category: "env",
        reversible: true,
        requiresAdmin: false,
        signature: "CHG-EMPTY",
        payload: { scope: "user", name: "DEMO_EMPTY", from: "", to: null },
      } as RollbackAction,
    ],
    manual: [],
    warnings: [],
  };

  it("count as unset when checking a plan", async () => {
    const adapter = new FakeEnvironmentAdapter();
    expect(await preflightPlan(unsetPlan, adapter)).toEqual([]);
  });

  it("are deleted with a real null in PowerShell scripts", () => {
    const { store } = seededStore();
    try {
      const script = generateRollbackScript(unsetPlan, store, "powershell");
      expect(script).toContain("[NullString]::Value");
      expect(script).not.toMatch(/SetEnvironmentVariable\([^)]*\$null/);
    } finally {
      store.close();
    }
  });
});
