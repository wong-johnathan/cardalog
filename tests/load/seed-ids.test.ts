import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { CatalogueRecordSchema } from "../../src/contracts/catalogue";
import { IdSchema } from "../../src/contracts/common";
import { AddLotRequestSchema, PrivateLotSchema } from "../../src/contracts/inventory";
import { fixtureUuid } from "./seed-ids";

it("load identities pass installed real DTOs; raw md5 remains a rejected negative control", () => {
  const raw = createHash("md5").update("r7-variant-1").digest("hex");
  const invalid = `${raw.slice(0,8)}-${raw.slice(8,12)}-${raw.slice(12,16)}-${raw.slice(16,20)}-${raw.slice(20)}`;
  expect(IdSchema.safeParse(invalid).success).toBe(false);
  const variant = fixtureUuid("r7-variant-1");
  expect(CatalogueRecordSchema.safeParse({
    id: variant, card_id: fixtureUuid("r7-card-1"), printing_id: fixtureUuid("r7-print-1"),
    game: "MTG", name: "Synthetic 000001", set_code: "SYNTHETIC-R7", collector_number: "1",
    language: "en", finish: "NORMAL", is_promo: false, release_date: "2026-01-01",
    source: "SYNTHETIC:v1", source_id: "r7-1", attributes: {}, faces: [],
  }).success).toBe(true);
  expect(AddLotRequestSchema.safeParse({variant_id: variant, condition: "NM", quantity: 1, expected_stock_version: 0, idempotency_key: "load-positive"}).success).toBe(true);
  const lot = fixtureUuid(`${fixtureUuid("owner-0")}-lot-1`);
  expect(PrivateLotSchema.safeParse({ id: lot, variant_id: variant, condition: "NM", quantity: 1,
    cost: {unit_cost: null, cost_provenance: "UNKNOWN"}, acquired_at: "2026-01-01T00:00:00Z",
    fifo_tie_id: lot, version: 0, cost_version: 0 }).success).toBe(true);
});

it("all 100k card/printing/variant and 10k lot identities are valid, unique, deterministic and reference-compatible", () => {
  const ids = new Set<string>();
  for (const prefix of ["r7-card-", "r7-print-", "r7-variant-", `${fixtureUuid("owner-0")}-lot-`]) {
    const count = prefix.endsWith("-lot-") ? 10_000 : 100_000;
    for (let n = 1; n <= count; n++) {
      const id = fixtureUuid(prefix+n);
      if (!IdSchema.safeParse(id).success) throw Error(`INVALID_SEED_UUID:${prefix}${n}`);
      expect(ids.has(id)).toBe(false);
      ids.add(id);
    }
  }
  expect(ids.size).toBe(310_000);
  expect(fixtureUuid("r7-variant-1")).toBe(fixtureUuid("r7-variant-"+1));
}, 30000);
