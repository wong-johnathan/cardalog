import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";

type Fixture = Awaited<ReturnType<typeof ingestionFixture>>;
const at = "2026-01-01T00:00:00.000Z";
const nextAt = "2026-01-02T00:00:00.000Z";
const row = (product_id: string, finish = "NORMAL", market_price_cents: string | null = "12") => ({
  product_id, group_id: "71", name: "Authored product fixture", set_name: "Authored set fixture", collector_number: "01a",
  attributes: { rarity: "Rare", type: "Character" }, finish, market_price_cents,
});
const page = (game = "LORCANA", cursor = "test:1", previous_cursor: string | null = null, rows: unknown[] = [row("123")], observed_at = at) => ({
  source: "TCGCSV", game, cursor, previous_cursor, observed_at, snapshot_version: observed_at, mapping_version: "tcgcsv-v1", code_version: "TCGCSV-v1", rows,
});
async function approve(f: Fixture, game: string) {
  await f.db.c.query('INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES($1,\'TCGCSV\',\'Test-only authored fixtures\',now(),true)', [game]);
}
async function claim(f: Fixture, game: string) {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES($1,'ingestion.v1','ingestion',$2)`, [f.role, `TCGCSV:${game}`]);
  return (await f.c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [`TCGCSV:${game}`])).rows[0] as { job_id: string; run_id: string; fence: string };
}
const apply = async (f: Fixture, lease: Awaited<ReturnType<typeof claim>>, payload: unknown) => (await f.c.query("SELECT ingest_tcgcsv_page_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) result", [lease.job_id, lease.run_id, lease.fence, JSON.stringify(payload)])).rows[0]!.result;
describe("approved TCGCSV admission", () => {
  it("requires admin approval, exact game capability and fence, and denies the old fixture entry", async () => {
    const f = await ingestionFixture(); try {
      const lease = await claim(f, "LORCANA");
      await expect(apply(f, lease, page())).rejects.toMatchObject({ code: "42501", message: "FORBIDDEN" });
      expect((await f.c.query('SELECT cursor,accepted_count FROM "WorkerJob" WHERE id=$1', [lease.job_id])).rows[0]).toEqual({ cursor:null, accepted_count:0 });
      expect((await f.c.query('SELECT count(*)::int n FROM "Card"')).rows[0].n).toBe(0);
      await expect(f.c.query('INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES(\'LORCANA\',\'TCGCSV\',\'invalid runtime self approval\',now(),true)')).rejects.toMatchObject({ code:"42501" });
      await approve(f, "LORCANA");
      await expect(apply(f, f.lease, page())).rejects.toMatchObject({ code:"42501", message:"FORBIDDEN" });
      await expect(apply(f, { ...lease, fence: "999" }, page())).rejects.toMatchObject({ code:"42501",message:"FORBIDDEN" });
      await expect(apply(f, lease, page("MTG"))).rejects.toMatchObject({ code:"42501",message:"FORBIDDEN" });
      await expect(f.apply(page(), f.c, lease)).rejects.toMatchObject({ code:"22023" });
      await expect(apply(f, lease, page("LORCANA", "future", null, [], "2999-01-01T00:00:00Z"))).rejects.toMatchObject({ code:"22023",message:"FUTURE_SNAPSHOT" });
      await apply(f, lease, page());
      await f.db.c.query('UPDATE "ProviderApproval" SET enabled=false WHERE game_code=\'LORCANA\'');
      await expect(apply(f, lease, page("LORCANA","test:2","test:1"))).rejects.toMatchObject({ code:"42501",message:"FORBIDDEN" });
      // Revocation must also prevent a replay using the previously valid lease.
      await expect(apply(f, lease, page())).rejects.toMatchObject({ code:"42501",message:"FORBIDDEN" });
    } finally { await f.close(); }
  });
  it("preserves stable product/finish/game identity and stores exact immutable USD market observations", async () => {
    const f = await ingestionFixture(); try {
      await approve(f, "LORCANA"); await approve(f, "POKEMON");
      const lease = await claim(f, "LORCANA"); const other = await claim(f,"POKEMON");
      const first = page("LORCANA", "initial", null, [row("123"),row("123","COLD_FOIL","35"),row("124","NORMAL",null)]);
      const receipt = await apply(f, lease, first);
      expect(receipt).toMatchObject({ source:"TCGCSV",synthetic:false });
      expect(await apply(f, lease, first)).toEqual(receipt);
      await expect(apply(f, lease, { ...first, rows: [row("123","NORMAL","90")] })).rejects.toMatchObject({ code:"23505",message:"IDEMPOTENCY_CONFLICT" });
      await expect(apply(f, lease, page("LORCANA","wrong","stale"))).rejects.toMatchObject({ code:"40001",message:"CHECKPOINT_CHANGED" });
      const initial = (await f.c.query('SELECT s.source_id,v.id,v.printing_id,p.card_id,c.game_code,c.name FROM "SourceIdentity" s JOIN "Variant" v ON v.id=s.target_id JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id ORDER BY s.source_id')).rows;
      expect(initial).toHaveLength(3);
      const a = initial.find(r=>r.source_id==="123:NORMAL")!, b=initial.find(r=>r.source_id==="123:COLD_FOIL")!, c=initial.find(r=>r.source_id==="124:NORMAL")!;
      expect(a.card_id).toBe(b.card_id); expect(a.printing_id).toBe(b.printing_id); expect(a.id).not.toBe(b.id);
      expect(a.name).toBe(c.name); expect(a.card_id).not.toBe(c.card_id);
      await apply(f,other,page("POKEMON","initial",null,[row("123","REVERSE_HOLOFOIL","64")]));
      expect((await f.c.query('SELECT count(*)::int n FROM "Card"')).rows[0].n).toBe(3);
      await apply(f,lease,page("LORCANA","next","initial",[row("123","NORMAL","99"),row("123","COLD_FOIL",null)],nextAt));
      expect((await f.c.query('SELECT s.source_id,v.id,v.printing_id,p.card_id,c.game_code,c.name FROM "SourceIdentity" s JOIN "Variant" v ON v.id=s.target_id JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id WHERE c.game_code=\'LORCANA\' ORDER BY s.source_id')).rows).toEqual(initial);
      const actual = (await f.c.query('SELECT source,currency,quote_type,source_scope,value_cents::text,as_of FROM "PricePoint" WHERE variant_id=$1 ORDER BY as_of',[a.id])).rows;
      expect(actual).toEqual([
        { source:"TCGCSV",currency:"USD",quote_type:"MARKET",source_scope:"FINISH",value_cents:"12",as_of:new Date(at) },
        { source:"TCGCSV",currency:"USD",quote_type:"MARKET",source_scope:"FINISH",value_cents:"99",as_of:new Date(nextAt) },
      ]);
      await apply(f,lease,page("LORCANA","conflict","next",[row("123","NORMAL","999"),{ ...row("123"),collector_number:"changed" }],nextAt));
      expect((await f.c.query('SELECT reason FROM "Quarantine" ORDER BY reason')).rows).toEqual([{ reason:"AMBIGUOUS_IDENTITY" },{ reason:"PRICE_CONFLICT" }]);
      expect((await f.c.query('SELECT value_cents::text FROM "PricePoint" WHERE variant_id=$1 ORDER BY as_of DESC LIMIT 1',[a.id])).rows[0].value_cents).toBe("99");
      const noPrice = (await f.c.query('SELECT value_cents FROM "PricePoint" WHERE variant_id=$1 ORDER BY as_of DESC LIMIT 1',[b.id])).rows[0];
      expect(noPrice.value_cents).toBeNull();
      await expect(apply(f,lease,page("LORCANA","old","conflict",[],at))).rejects.toMatchObject({ code:"22023",message:"OUT_OF_ORDER_SNAPSHOT" });
      await apply(f,lease,page("LORCANA","DONE","conflict",[],nextAt));
      expect((await f.db.c.query('SELECT game_code,enabled,cursor FROM "TCGCSVSyncStatus" ORDER BY game_code')).rows).toEqual([
        { game_code:"MTG",enabled:false,cursor:null }, { game_code:"POKEMON",enabled:true,cursor:"initial" },
        { game_code:"RIFTBOUND",enabled:false,cursor:null }, { game_code:"LORCANA",enabled:true,cursor:"DONE" },
      ]);
      expect((await f.c.query('SELECT set_code,language,faces FROM "Printing" WHERE id=$1',[a.printing_id])).rows[0]).toEqual({ set_code:"TCGCSV-71",language:"en",faces:[] });
    } finally { await f.close(); }
  });
  it("rejects source payload fields and quarantines unsupported mapping without persisting art or rules", async () => {
    const f = await ingestionFixture(); try {
      await approve(f,"LORCANA"); const lease=await claim(f,"LORCANA");
      await expect(apply(f,lease,page("LORCANA","extra",null,[{ ...row("123"),image_url:"https://example.test/never-store" }]))).rejects.toMatchObject({ code:"22023",message:"VALIDATION" });
      const invalid = { ...row("124"), attributes:{ ...row("124").attributes, rules_text:"Never store this text" } };
      await apply(f,lease,page("LORCANA","invalid",null,[row("123","UNKNOWN"),invalid]));
      expect((await f.c.query('SELECT count(*)::int n FROM "Card"')).rows[0].n).toBe(0);
      const quarantines=(await f.c.query('SELECT reason,payload_ref FROM "Quarantine" ORDER BY reason')).rows;
      expect(quarantines).toEqual([
        {reason:"INVALID_MAPPING",payload_ref:expect.stringMatching(/^sha256:[a-f0-9]{64}$/)},
        {reason:"UNSUPPORTED_VARIANT",payload_ref:expect.stringMatching(/^sha256:[a-f0-9]{64}$/)},
      ]);
      expect(JSON.stringify(quarantines)).not.toContain("Never store");
    } finally { await f.close(); }
  });
});
