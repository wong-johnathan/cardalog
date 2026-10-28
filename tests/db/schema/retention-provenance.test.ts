import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, seed } from "./fixtures";

it.each(["seller","buyer"] as const)("deletion completion is rejected with pending %s obligations", async (role) => {
  const f = await database();
  try {
    const ids = await seed(f.c);
    await f.c.query("BEGIN");
    await f.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[ids[role]]);
    await expect((async () => {
      await f.c.query('INSERT INTO "DeletionRecord"(subject_id,effective_deleted_at,purge_at,phase) VALUES ($1,now(),(now() AT TIME ZONE \'UTC\'+interval \'6 months\') AT TIME ZONE \'UTC\',\'DELETED_COMPLETE\')',[ids[role]]);
      await f.c.query("COMMIT");
    })()).rejects.toMatchObject({code:"23514"});
    await f.c.query("ROLLBACK");
    expect((await f.c.query('SELECT count(*)::int n FROM "DeletionRecord"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});
it.each(["email","session","profile","token","sharing","preference"])("deletion completion rejects residual %s instead of starting retention clock", async (residual) => {
  const f = await database();const subject = randomUUID();
  try {
    await f.c.query('INSERT INTO "User"(id,disabled_at) VALUES ($1,now())',[subject]);
    const statements: Record<string,string> = {
      email:'UPDATE "User" SET email_norm=\'synthetic@example.invalid\' WHERE id=$1',
      session:'INSERT INTO "Session" VALUES ($1,$1,\'synthetic\',now()+interval \'1 hour\',NULL)',
      profile:'INSERT INTO "UserProfile"(user_id,display_name) VALUES ($1,\'fixture\')',
      token:'INSERT INTO "AuthToken"(id,user_id,kind,token_hash,expires_at) VALUES ($1,$1,\'RESET\',\'synthetic\',now())',
      sharing:'INSERT INTO "ShareSetting"(user_id) VALUES ($1)',
      preference:'INSERT INTO "PreferredGame" VALUES ($1,\'MTG\')',
    };
    await f.c.query(statements[residual]!,[subject]);
    await f.c.query("BEGIN");
    await expect((async () => {
      await f.c.query('INSERT INTO "DeletionRecord"(subject_id,effective_deleted_at,purge_at,phase) VALUES ($1,now(),(now() AT TIME ZONE \'UTC\'+interval \'6 months\') AT TIME ZONE \'UTC\',\'DELETED_COMPLETE\')',[subject]);
      await f.c.query("COMMIT");
    })()).rejects.toMatchObject({code:"23514"});
    await f.c.query("ROLLBACK");
  } finally {await f.close();}
});
it("month-end retention deadlines and read cutoff remain exact even without physical purge", async () => {
  const f = await database();const subject = randomUUID();
  try {
    await f.c.query('INSERT INTO "User"(id,disabled_at) VALUES ($1,now())',[subject]);
    expect((await f.c.query("SELECT ('2027-08-31T12:00:00Z'::timestamptz AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC' AS deadline")).rows[0].deadline.toISOString()).toBe("2028-02-29T12:00:00.000Z");
    await f.c.query('INSERT INTO "DeletionRecord"(subject_id,effective_deleted_at,purge_at,phase) VALUES ($1,now()-interval \'1 year\',((now()-interval \'1 year\') AT TIME ZONE \'UTC\'+interval \'6 months\') AT TIME ZONE \'UTC\',\'DELETED_COMPLETE\')',[subject]);
    await f.c.query('INSERT INTO "RetainedEvidence" SELECT subject_id,\'fixture\',$2,decode(\'0001\',\'hex\'),\'external-key-reference\',purge_at FROM "DeletionRecord" WHERE subject_id=$1',[subject,randomUUID()]);
    expect((await f.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(1);
    expect((await f.c.query('SELECT count(*)::int n FROM "ReadableRetainedEvidence"')).rows[0].n).toBe(0);
    await f.c.query("BEGIN");
    await expect((async () => {await f.c.query('UPDATE "RetainedEvidence" SET purge_at=purge_at+interval \'1 hour\'');await f.c.query("COMMIT");})()).rejects.toMatchObject({code:"23514"});
    await f.c.query("ROLLBACK");
  } finally {await f.close();}
});
it("missing and explicit zero reference prices remain distinct; known/zero/unknown cost provenance are valid exact states", async () => {
  const f = await database();
  try {
    const ids = await seed(f.c);
    for (const [value,provenance] of [[null,"UNKNOWN"],[0,"RECORDED_ZERO"],[1,"RECORDED"]]) {
      const lot = randomUUID();
      await f.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',1,$4,$5,now(),$1)',[lot,ids.seller,ids.variant,value,provenance]);
    }
    for (const [source,value] of [["missing",null],["zero",0]]) await f.c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,$3,\'USD\',\'reference\',\'finish-only\',$4,now())',[randomUUID(),ids.variant,source,value]);
    expect((await f.c.query('SELECT source,value_cents::text FROM "PricePoint" ORDER BY source')).rows).toEqual([{source:"missing",value_cents:null},{source:"zero",value_cents:"0"}]);
    expect((await f.c.query('SELECT unit_cost_cents::text,cost_provenance FROM "Lot" WHERE condition=\'LP\' ORDER BY unit_cost_cents NULLS FIRST')).rows).toEqual([
      {unit_cost_cents:null,cost_provenance:"UNKNOWN"},{unit_cost_cents:"0",cost_provenance:"RECORDED_ZERO"},{unit_cost_cents:"1",cost_provenance:"RECORDED"},
    ]);
  } finally {await f.close();}
});
