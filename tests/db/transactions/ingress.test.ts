import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test } from "vitest";
import { runtimeFixture } from "./runtime-fixture";

// Pinned pg Query COPY hook, with a bounded synthetic single-row payload. No
// external files/programs, driver install or undocumented SQL bypass involved.
function copy(c:pg.Client,sql:string,row:string) {
  class CopyRow extends pg.Query {
    handleCopyInResponse(connection:{sendCopyFromChunk:(bytes:Buffer)=>void;endCopyFrom:()=>void}) {
      connection.sendCopyFromChunk(Buffer.from(row));connection.endCopyFrom();
    }
  }
  return new Promise<void>((resolve,reject)=>{const q=new CopyRow(sql);q.on('end',()=>resolve());q.on('error',reject);c.query(q);});
}

test('COPY FROM STDIN reaches the same immediate scope gate and positive seal as INSERT',async()=>{
  const f=await runtimeFixture();try {
    const id=randomUUID();const hash='a'.repeat(64);
    const sql='COPY "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) FROM STDIN';
    const row=`${id}\t${f.ids.seller}\t${f.ids.variant}\tNM\t1\t150\tACTIVE\n`;
    await expect(copy(f.a,sql,row)).rejects.toMatchObject({code:'42501'});
    await f.a.query('BEGIN');
    const principal=(await f.a.query('SELECT enter_auth_v1(\'OfferFixture.v1\',$1,$2,$1,$3,\'copy\',$4,$5) principal',[f.ids.seller,f.session,f.ids.variant,hash,id])).rows[0].principal;
    await f.a.query('SELECT prepare_write_v1()');
    await copy(f.a,sql,row);
    await f.a.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant]);
    await f.a.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'OfferFixture.v1\',\'copy\',$3,\'Listing\',$1,0,\'ACCEPTED\')',[id,principal,hash]);
    await f.a.query('SELECT seal_write_v1($1)',[id]);await f.a.query('COMMIT');
    expect((await f.a.query('SELECT quantity FROM "Listing" WHERE id=$1',[id])).rows).toEqual([{quantity:1}]);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

test.each([false,true])('ON CONFLICT reaches scoped INSERT and UPDATE paths (conflicting=%s)',async(conflicting)=>{
  const f=await runtimeFixture();try {
    const id=conflicting?f.ids.listing:randomUUID(),receipt=id;
    await f.a.query('BEGIN');
    const principal=(await f.a.query('SELECT enter_auth_v1(\'OfferFixture.v1\',$1,$2,$1,$3,\'upsert\',$4,$5) principal',[f.ids.seller,f.session,f.ids.variant,'b'.repeat(64),receipt])).rows[0].principal;
    await f.a.query('SELECT prepare_write_v1()');
    // Both BEFORE INSERT and (on conflict) BEFORE UPDATE must admit the tuple.
      await f.a.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',1,150,\'ACTIVE\') ON CONFLICT(id) DO UPDATE SET quantity=excluded.quantity,version="Listing".version+1',[id,f.ids.seller,f.ids.variant]);
      await f.a.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant]);
      await f.a.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'OfferFixture.v1\',\'upsert\',$3,\'Listing\',$1,$4,\'ACCEPTED\')',[receipt,principal,'b'.repeat(64),conflicting?1:0]);
      await f.a.query('SELECT seal_write_v1($1)',[receipt]);await f.a.query('COMMIT');
      expect((await f.a.query('SELECT quantity,version FROM "Listing" WHERE id=$1',[id])).rows).toEqual([{quantity:1,version:conflicting?1:0}]);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

test('absent production cascade class: owned synthetic FK cascade still reaches the protected child immediate deny gate',async()=>{
  const f=await runtimeFixture();try {
    const actions=(await f.db.c.query(`SELECT confdeltype,confupdtype FROM pg_constraint WHERE connamespace=$1::regnamespace AND contype='f'`,[f.db.schema])).rows;
    expect(actions.every(r=>['a','r'].includes(r.confdeltype)&&['a','r'].includes(r.confupdtype))).toBe(true);
    // Migrator-owned synthetic parent exercises a class NOT installed in the
    // application. No production parent or permission is made supported.
    await f.db.c.query('CREATE TABLE "CascadeProbe"(id uuid PRIMARY KEY)');
    await f.db.c.query('INSERT INTO "CascadeProbe" VALUES ($1)',[f.ids.seller]);
    await f.db.c.query('ALTER TABLE "Session" ADD CONSTRAINT fixture_cascade FOREIGN KEY(user_id) REFERENCES "CascadeProbe" ON DELETE CASCADE NOT VALID');
    await f.db.c.query(`GRANT SELECT,DELETE ON "CascadeProbe" TO "${f.role}"`);
    await expect(f.a.query('DELETE FROM "CascadeProbe" WHERE id=$1',[f.ids.seller])).rejects.toMatchObject({code:'42501'});
    expect((await f.a.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(1);
  }finally{await f.close();}
});
