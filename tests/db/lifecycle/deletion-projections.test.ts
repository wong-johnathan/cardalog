import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { database, seed } from '../schema/fixtures';

// Migrator synthetic fixtures exercise deferred equations on real PostgreSQL;
// NOT security, encrypted-envelope or key-destruction evidence.
async function acquisitionFixture() {
  const db=await database();
  const ids=await seed(db.c);
  const acquisition=randomUUID();
  await db.c.query(`INSERT INTO "CounterpartAcquisition" VALUES($1,$2,$3,$4,'NM',
    (SELECT acquired_at FROM "Lot" WHERE id=$3),(SELECT fifo_tie_id FROM "Lot" WHERE id=$3),5,100,'RECORDED',$5)`,
  [acquisition,ids.seller,ids.lot,ids.variant,randomUUID()]);
  return {db,ids,acquisition};
}
test('compacted acquisition validates owner independently, never using a neutral private-chain copy',async()=>{
  const {db,ids,acquisition}=await acquisitionFixture();
  try {
    await expect(db.c.query('UPDATE "CounterpartAcquisition" SET owner_id=$1 WHERE id=$2',[ids.buyer,acquisition])).rejects.toThrow();
  } finally {await db.close();}
});
test('compacted acquisition immutable original quantity is not current remaining quantity',async()=>{
  const {db,ids}=await acquisitionFixture();
  try {
    await db.c.query('UPDATE "Lot" SET quantity=quantity-1,version=version+1 WHERE id=$1',[ids.lot]);
    expect((await db.c.query('SELECT original_quantity FROM "CounterpartAcquisition" WHERE lot_id=$1',[ids.lot])).rows).toEqual([{original_quantity:5}]);
  } finally {await db.close();}
});
test('two simultaneous acquisition origins cannot be committed',async()=>{
  const {db,ids,acquisition}=await acquisitionFixture();
  try {
    // A compacted origin must match its lot immutable FIFO/variant/condition.
    await expect(db.c.query('UPDATE "CounterpartAcquisition" SET fifo_tie_id=$1 WHERE id=$2',[randomUUID(),acquisition])).rejects.toThrow();
    expect((await db.c.query('SELECT fifo_tie_id FROM "Lot" WHERE id=$1',[ids.lot])).rows[0].fifo_tie_id).toBe(ids.lot);
  } finally {await db.close();}
});
test('detached watermark may only belong to its conversation owner',async()=>{
  const db=await database();const ids=await seed(db.c);const conversation=randomUUID(),message=randomUUID();
  try {
    await db.c.query(`INSERT INTO "CounterpartConversation" VALUES($1,$2,'SELLER',$3,clock_timestamp())`,[conversation,ids.seller,ids.variant]);
    await db.c.query(`INSERT INTO "CounterpartMessage" VALUES($1,$2,'DELETED_COUNTERPARTY',NULL,clock_timestamp(),'NEUTRAL')`,[message,conversation]);
    await expect(db.c.query('INSERT INTO "CounterpartReadWatermark" VALUES($1,$2,$3)',[ids.buyer,conversation,message])).rejects.toThrow();
  } finally {await db.close();}
});
test('journal inventory deadline cannot drift from the committed purge deadline',async()=>{
  const db=await database();const subject=randomUUID();
  try {
    await db.c.query('INSERT INTO "User"(id,disabled_at) VALUES($1,clock_timestamp())',[subject]);
    await db.c.query(`INSERT INTO "DeletionRecord"(subject_id,phase,effective_deleted_at,purge_at)
      SELECT $1,'DELETED_COMPLETE',t,(t AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC' FROM (SELECT clock_timestamp() t)s`,[subject]);
    await expect(db.c.query(`INSERT INTO "RetentionInventory"(id,kind,opaque_ref,subject_id,created_at,expires_at,status)
      SELECT $2,'JOURNAL','opaque',$1,clock_timestamp(),purge_at+interval '31 days','PRESENT' FROM "DeletionRecord" WHERE subject_id=$1`,[subject,randomUUID()])).rejects.toThrow();
  } finally {await db.close();}
});
