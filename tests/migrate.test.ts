import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureConfig } from "../src/core/config.js";
import { seedDemo } from "../src/core/demo.js";
import { refreshOldCases } from "../src/core/run.js";
import { Store } from "../src/core/store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("cases opened by 1.0", () => {
  it("get their leads worked out again once", () => {
    mkdirSync(path.join(process.cwd(), ".envidence"), { recursive: true });
    const root = mkdtempSync(path.join(process.cwd(), ".envidence", "vitest-migrate-"));
    roots.push(root);
    const seed = seedDemo(root);
    const config = ensureConfig(seed.home);
    const store = new Store(seed.home);
    try {
      const fresh = store.getCase(seed.caseRecord.id);
      if (!fresh) throw new Error("demo case missing");
      const stale = { ...fresh.findings[0], signature: "CHG-OLD", title: "VS Code extension removed" };
      store.saveCase({ ...fresh, findings: [stale, stale], summary: "Top suspect: something old" });
      store.setMeta("findingsVersion", "1");

      expect(refreshOldCases(store, config)).toBe(1);
      const after = store.getCase(seed.caseRecord.id);
      expect(after?.findings.map((finding) => finding.title)).toEqual(
        fresh.findings.map((finding) => finding.title),
      );
      expect(after?.summary).toMatch(/^Strongest lead: /);
      expect(refreshOldCases(store, config)).toBe(0);
    } finally {
      store.close();
    }
  });
});
