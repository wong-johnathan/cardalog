import { expect, test } from "vitest";
import { provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { runtimeFixture } from "./runtime-fixture";

test.each([
  ['table','CREATE TABLE "FutureProtected"(id uuid)'],
  ['view','CREATE VIEW "FutureWritable" AS SELECT * FROM "Listing"'],
  ['partition','CREATE TABLE "FuturePartitioned"(id uuid) PARTITION BY HASH(id)'],
  ['column','ALTER TABLE "Listing" ADD COLUMN future_owner uuid'],
] as const)('new unclassified %s fails closed provisioning instead of inheriting an old gate classification',async(_,ddl)=>{
  const f=await runtimeFixture(); try {
    await f.db.c.query(ddl);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('GUARD_OBJECT_DRIFT');
  } finally {await f.close();}
});

test.each([
  ['function',"CREATE FUNCTION future_helper() RETURNS integer LANGUAGE sql AS 'SELECT 1'"],
  ['procedure',"CREATE PROCEDURE future_procedure() LANGUAGE sql AS 'SELECT 1'"],
  ['overload',"CREATE FUNCTION enter_cost_v1(integer) RETURNS integer LANGUAGE sql AS 'SELECT $1'"],
] as const)('unclassified %s is rejected by the corresponding complete routine inventory',async(kind,ddl)=>{
  const f=await runtimeFixture();try {
    await f.db.c.query(ddl);
    if(kind==='overload')await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('GUARD_FUNCTION_DRIFT');
    else await expect(provisionValidatorOwners(f.db.c,f.db.schema,f.validators)).rejects.toThrow('VALIDATOR_FUNCTION_INVENTORY_DRIFT');
  }finally{await f.close();}
});
