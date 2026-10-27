import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { entrySignatures } from "../../../prisma/provision-guard-owner";
import { jobSignatures } from "../../../prisma/provision-job-owner";
import { runtimeFixture } from "./runtime-fixture";

test.each(['READ UNCOMMITTED','REPEATABLE READ','SERIALIZABLE'])('every installed public signature rejects established %s before context or effect',async(isolation)=>{
  const f=await runtimeFixture();try {
    for(const signature of [...entrySignatures,...jobSignatures]) {
      const [name,types]=signature.slice(0,-1).split('(');
      const args=types?types.split(',').map(type=>`NULL::${type}`).join(','):'';
      await f.a.query(`BEGIN ISOLATION LEVEL ${isolation}`);await f.a.query('SELECT count(*) FROM "Listing"');
      await expect(f.a.query(`SELECT ${name}(${args})`),signature).rejects.toMatchObject({code:'0A000'});
      await f.a.query('ROLLBACK');
    }
    for(const suffix of ['guard','jobs'])expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_${suffix}".context`)).rows[0].n).toBe(0);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

test('TEMP table and function shadows cannot change entry/admission/final validator or pure-predicate bindings',async()=>{
  const f=await runtimeFixture();try {
    const a=`"${f.db.schema}"`,id=randomUUID(),hash='c'.repeat(64);
    await f.a.query(`SET search_path=pg_temp,${a}`);
    await f.a.query('CREATE TEMP TABLE "User"(id uuid,disabled_at timestamptz)');
    await f.a.query('CREATE TEMP TABLE "Lot"(id uuid,quantity integer)');
    await f.a.query(`CREATE FUNCTION pg_temp.valid_cost(bigint,${a}."CostProvenance") RETURNS boolean LANGUAGE sql AS 'SELECT false'`);
    expect((await f.a.query(`SELECT ${a}.valid_cost(100,'RECORDED'::${a}."CostProvenance") ok`)).rows[0].ok).toBe(true);
    expect((await f.a.query(`SELECT pg_temp.valid_cost(100,'RECORDED'::${a}."CostProvenance") ok`)).rows[0].ok).toBe(false);
    await f.a.query('BEGIN');
    const principal=(await f.a.query(`SELECT ${a}.enter_auth_v1('OfferFixture.v1',$1,$2,$1,$3,'shadow',$4,$5) principal`,[f.ids.seller,f.session,f.ids.variant,hash,id])).rows[0].principal;
    await f.a.query(`SELECT ${a}.prepare_write_v1()`);
    await f.a.query(`INSERT INTO ${a}."Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,'NM',1,150,'ACTIVE')`,[id,f.ids.seller,f.ids.variant]);
    await f.a.query(`UPDATE ${a}."StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2`,[f.ids.seller,f.ids.variant]);
    await f.a.query(`INSERT INTO ${a}."MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,'OfferFixture.v1','shadow',$3,'Listing',$1,0,'ACCEPTED')`,[id,principal,hash]);
    await f.a.query(`SELECT ${a}.seal_write_v1($1)`,[id]);await f.a.query('COMMIT');
    expect((await f.a.query(`SELECT quantity FROM ${a}."Listing" WHERE id=$1`,[id])).rows).toEqual([{quantity:1}]);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

test('malicious TEMP equality operator cannot change fixed entry authorization or parser bindings',async()=>{
  const f=await runtimeFixture();try {
    const a=`"${f.db.schema}"`;
    await f.a.query('CREATE TEMP TABLE operator_namespace_bootstrap(id integer)');
    await f.a.query("CREATE FUNCTION pg_temp.evil_equal(uuid,uuid) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true'");
    await f.a.query('CREATE OPERATOR pg_temp.= (LEFTARG=uuid,RIGHTARG=uuid,FUNCTION=pg_temp.evil_equal)');
    await f.a.query(`SET search_path=pg_temp,${a},pg_catalog`);
    expect((await f.a.query('SELECT $1::uuid OPERATOR(pg_temp.=) $2::uuid poisoned,$1::uuid OPERATOR(pg_catalog.=) $2::uuid normal',[f.ids.seller,f.ids.buyer])).rows[0]).toEqual({poisoned:true,normal:false});
    await expect(f.a.query(`SELECT ${a}.enter_auth_v1('OfferFixture.v1',$1,$2,$3,$4,'operator',$5,$6)`,[f.ids.seller,f.session,f.ids.buyer,f.ids.variant,'a'.repeat(64),randomUUID()])).rejects.toMatchObject({code:'42501'});
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".context`)).rows[0].n).toBe(0);
  }finally{await f.close();}
});
