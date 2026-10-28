import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { runtimeFixture } from "./runtime-fixture";

it("registered fixture identity cannot substitute buyer while retaining seller session", async () => {
  const f = await runtimeFixture();
  try {
    const buyer = { ...f.definition, identity: { ...f.definition.identity, user_id: f.ids.buyer },
      discover: async () => ({ kind: "OWNER" as const, owner: f.ids.buyer, variant: f.ids.variant, listing_ids: [], reservation_ids: [], lot_ids: [] }) };
    await expect(executeGuarded(f.runtime,buyer,"wrong-session",{value:0})).rejects.toThrow("FORBIDDEN");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

it("authenticated buyer fixture cannot use seller-bound callback effects", async () => {
  const f = await runtimeFixture();
  try {
    const buyer = { ...f.definition, identity: { kind: "USER" as const, user_id: f.ids.buyer, session_id: f.buyerSession },
      discover: async () => ({ kind: "OWNER" as const, owner: f.ids.buyer, variant: f.ids.variant, listing_ids: [], reservation_ids: [], lot_ids: [] }) };
    await expect(executeGuarded(f.runtime,buyer,"wrong-effect",{value:0})).rejects.toThrow("mutation scope denied");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'wrong-effect\'')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});
