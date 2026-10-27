import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalPayload, ReceiptReferenceSchema, IdSchema, ConditionSchema } from "../../src/contracts/common";

describe("fail-closed foundation harness", () => {
  it.each(["db", "browser", "load", "unknown"])("missing %s suite never reports success", (suite) => {
    const fixture = mkdtempSync(join(tmpdir(), "cardalog-empty-suite-"));
    try {
      const script = fileURLToPath(new URL("../../scripts/run-suite.mjs", import.meta.url));
      const result = spawnSync(process.execPath, [script, suite], { encoding: "utf8", cwd: fixture });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("BLOCKED:");
    } finally { rmSync(fixture, { recursive: true }); }
  });
  it("rejects invalid canonical payloads and cycles", () => {
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const value of [cycle, 1.5, -0, Infinity, 1n, new Date(), [undefined], { [Symbol("x")]: 1 }]) {
      expect(() => canonicalPayload(value)).toThrow();
    }
    expect(canonicalPayload(JSON.parse('{"__proto__":1,"a":0}'))).toBe('{"__proto__":1,"a":0}');
  });
  it("does not accept business evidence or private fields in receipt references", () => {
    expect(ReceiptReferenceSchema.safeParse({ receipt_id: "3c6bd970-cb42-4f7c-bbcf-403c03a8b6b9" }).success).toBe(true);
    expect(ReceiptReferenceSchema.safeParse({ receipt_id: "bad" }).success).toBe(false);
    expect(ReceiptReferenceSchema.safeParse({ receipt_id: "3c6bd970-cb42-4f7c-bbcf-403c03a8b6b9", cost: "12" }).success).toBe(false);
    expect(IdSchema.safeParse("0001/x").success).toBe(false);
    expect(ConditionSchema.safeParse("MINT").success).toBe(false);
  });
});
