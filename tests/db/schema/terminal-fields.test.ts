import { expect, it } from "vitest";
import { database, seed } from "./fixtures";
import { completionFixture } from "./completion-fixture";

// Corrupt INSERT expressions before immutable rows exist. UPDATE-only tests cannot
// establish that the terminal validator checks the original inserted equations.
const invalidFields = [
  ["Transfer", "current_revision_id,seller_id,buyer_id", "current_revision_id,buyer_id,seller_id", "parties"],
  ["Transfer", "condition,quantity,agreed_unit_price_cents", "condition,quantity+1,agreed_unit_price_cents", "quantity"],
  ["Transfer", "quantity,agreed_unit_price_cents,", "quantity,agreed_unit_price_cents+1,", "buyer price"],
  ["Transfer", "condition,quantity,agreed_unit_price_cents", "'LP',quantity,agreed_unit_price_cents", "condition"],
  ["Transfer", "'BUYER'", "'WORKER'", "cause"],
  ["SaleAllocation", "condition,quantity,source_unit_cost_cents", "condition,quantity+1,source_unit_cost_cents", "quantity"],
  ["SaleAllocation", "condition,quantity,source_unit_cost_cents", "'LP',quantity,source_unit_cost_cents", "condition"],
  ["SaleAllocation", "quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents", "quantity,101,cost_provenance,101", "accepted cost"],
  ["SaleAllocation", "source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted", "NULL,'UNKNOWN',0,true", "accepted provenance"],
  ["LedgerEntry", "r.seller_id,", "r.buyer_id,", "recognition owner"],
  ["LedgerEntry", "'SALE'", "'OTHER'", "recognition kind"],
  ["LedgerEntry", "r.condition,r.quantity,", "'LP',r.quantity,", "condition"],
  ["LedgerEntry", "r.condition,r.quantity,", "r.condition,r.quantity+1,", "quantity"],
  ["LedgerEntry", "r.quantity*r.agreed_unit_price_cents,v.effective_cost_total_cents", "r.quantity*r.agreed_unit_price_cents+1,v.effective_cost_total_cents", "proceeds"],
  ["LedgerEntry", "v.effective_cost_total_cents,r.quantity*r.agreed_unit_price_cents-v.effective_cost_total_cents", "v.effective_cost_total_cents+1,r.quantity*r.agreed_unit_price_cents-v.effective_cost_total_cents-1", "accepted cost"],
  ["LedgerEntry", "r.quantity*r.agreed_unit_price_cents-v.effective_cost_total_cents", "r.quantity*r.agreed_unit_price_cents-v.effective_cost_total_cents+1", "gross"],
  ["Lot", "to_user_id,variant_id", "from_user_id,variant_id", "acquisition owner"],
  ["Lot", "condition,quantity,buyer_cost_cents", "condition,quantity+1,buyer_cost_cents", "acquisition quantity"],
  ["Lot", "condition,quantity,buyer_cost_cents", "'LP',quantity,buyer_cost_cents", "acquisition condition"],
  ["Lot", "condition,quantity,buyer_cost_cents", "condition,quantity,buyer_cost_cents+1", "acquisition cost"],
] as const;
it.each(invalidFields)("rejects terminal INSERT %s with invalid %s -> %s (%s)", async (table, from, to) => {
  const f = await database();
  try {
    const ids = await seed(f.c);
    await f.c.query("BEGIN");
    let injected = false;
    const query = async (sql: string, params: unknown[]) => {
      if (sql.startsWith(`INSERT INTO "${table}"`)) {
        expect(sql).toContain(from); sql = sql.replace(from, to); injected = true;
      }
      return f.c.query(sql, params);
    };
    await expect((async () => { await completionFixture({ query }, ids); await f.c.query("COMMIT"); })()).rejects.toThrow();
    expect(injected).toBe(true);
    await f.c.query("ROLLBACK");
    expect((await f.c.query('SELECT status FROM "Reservation"')).rows[0].status).toBe("PENDING");
    expect((await f.c.query('SELECT quantity FROM "Lot" WHERE id=$1', [ids.lot])).rows[0].quantity).toBe(5);
    for (const name of ["Transfer", "SaleAllocation", "LedgerEntry"]) expect((await f.c.query(`SELECT count(*)::int n FROM "${name}"`)).rows[0].n).toBe(0);
  } finally { await f.close(); }
});
