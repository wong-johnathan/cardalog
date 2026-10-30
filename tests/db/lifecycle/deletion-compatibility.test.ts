import { expect, test, vi } from 'vitest';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { DealsService } from '../../../src/server/deals/service';
import { MessagesService } from '../../../src/server/messages/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
test('survivor status and detached thread contain no deleted linkage; detached send denied',async()=>{
 const f=await deletionRuntimeFixture({social:true});
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});const service=new DeletionService(repo);
  let d=await repo.read(f.ids.seller);for(let n=0;n<40 && d.phase!=='RECONCILING';n++) d=await service.step(d,1);
  expect(d.phase).toBe('RECONCILING');
  const buyer=new DealsService(f.runtime,{user_id:f.ids.buyer,session_id:f.bid},Buffer.alloc(32,1));
  const status=await buyer.statusBuyerDetail(f.ids.reservation);
  expect(status).toMatchObject({state:'COMPACTED',role:'BUYER',outcome:'COMPLETED',quantity:2,agreed_unit_price_cents:'150'});
  expect(JSON.stringify(status)).not.toContain(f.ids.seller);
  for(const key of ['listing_id','due_at','version','current_revision','seller_id']) expect(status).not.toHaveProperty(key);
  const messages=new MessagesService(f.runtime,{user_id:f.ids.buyer,session_id:f.bid});
  const thread=await messages.readThread(f.conversation);
  expect(thread).toMatchObject({state:'DETACHED_DELETED_COUNTERPARTY',owner_id:f.ids.buyer,unread_count:1});
  expect(JSON.stringify(thread)).not.toContain('deleted secret body');expect(JSON.stringify(thread)).not.toContain(f.ids.seller);
  expect(JSON.stringify(thread)).toContain('survivor body');
  expect(await messages.listThreads()).toHaveLength(1);
  const acknowledged=await messages.read({conversation_id:f.conversation,last_read_message_id:f.subjectMessage,idempotency_key:'detached-ack'});
  expect(acknowledged.current.unread_count).toBe(0);
  const repeated=await messages.read({conversation_id:f.conversation,last_read_message_id:f.subjectMessage,idempotency_key:'detached-ack'});
  expect(repeated.receipt_id).toBe(acknowledged.receipt_id);
  await expect(messages.read({conversation_id:f.conversation,last_read_message_id:f.ownMessage,idempotency_key:'own-ack'})).rejects.toThrow();
  await expect(messages.send({conversation_id:f.conversation,body:'not writable',idempotency_key:'send'})).rejects.toThrow();
 } finally {await f.close();}
});
