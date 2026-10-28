-- COORD-CR-01/02: bind locked Reservation version and close NULL dispatch.
-- Replacements retain existing function identity, ownership and exact ACLs.
-- No role, capability or product command is registered.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE OR REPLACE FUNCTION @a@.prepare_write_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; n integer; row_id uuid; uid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt recovery required'; END IF;
 FOR uid IN SELECT id FROM @g@.member_user WHERE xid=c.xid AND (id=c.owner_id OR c.recipe='COMPLETE') ORDER BY id LOOP
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text||':'||c.variant::text,0));
  INSERT INTO @g@.member_stock(xid,owner_id,variant) VALUES(c.xid,uid,c.variant);
 END LOOP;
 UPDATE @g@.context SET phase='STOCK_BOOTSTRAP' WHERE xid=c.xid;
 FOR uid IN SELECT owner_id FROM @g@.member_stock WHERE xid=c.xid ORDER BY owner_id LOOP
  INSERT INTO @g@.ticket VALUES(c.xid,'StockVersion','INSERT',pg_catalog.jsonb_build_object('user_id',uid,'variant_id',c.variant,'version',0));
  INSERT INTO @a@."StockVersion"(user_id,variant_id,version) VALUES(uid,c.variant,0) ON CONFLICT DO NOTHING;
  DELETE FROM @g@.ticket WHERE xid=c.xid;
  SELECT version INTO STRICT n FROM @a@."StockVersion" WHERE user_id=uid AND variant_id=c.variant FOR UPDATE;
  UPDATE @g@.member_stock SET initial_version=n WHERE xid=c.xid AND owner_id=uid;
  IF uid=c.owner_id THEN UPDATE @g@.context SET initial_stock_version=n WHERE xid=c.xid; END IF;
 END LOOP;
 SELECT (SELECT count(*) FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant)
  +(SELECT count(*) FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant)
  +(SELECT count(*) FROM @a@."Lot" WHERE user_id IN (c.owner_id,c.buyer) AND variant_id=c.variant) INTO n;
 IF n>10000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='mutation scope too large'; END IF;
 FOR row_id IN SELECT id FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant ORDER BY id FOR UPDATE LOOP INSERT INTO @g@.member_row(xid,relation_name,id) VALUES(c.xid,'Listing',row_id); END LOOP;
 FOR row_id IN SELECT id FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant ORDER BY id FOR UPDATE LOOP
  INSERT INTO @g@.member_row(xid,relation_name,id,initial_version) SELECT c.xid,'Reservation',id,version FROM @a@."Reservation" WHERE id=row_id;
 END LOOP;
 FOR row_id IN SELECT id FROM @a@."Lot" WHERE user_id IN (c.owner_id,c.buyer) AND variant_id=c.variant ORDER BY acquired_at,fifo_tie_id,id FOR UPDATE LOOP
  INSERT INTO @g@.member_row SELECT c.xid,'Lot',id,quantity,version FROM @a@."Lot" WHERE id=row_id;
 END LOOP;
 IF c.recipe='COMPLETE' AND NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=c.target AND seller_id=c.owner_id AND buyer_id=c.buyer AND variant_id=c.variant AND listing_id=c.listing AND current_revision_id=c.revision_id) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $fn$;

CREATE OR REPLACE FUNCTION @a@.seal_domain_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; r @a@."MutationReceipt";
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR receipt_id IS DISTINCT FROM c.proposed_receipt OR c.effects=0 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh receipt required'; END IF;
 SELECT * INTO STRICT r FROM @a@."MutationReceipt" WHERE id=receipt_id;
 IF c.recipe='LISTING' THEN
  IF r.resource_kind<>'Listing' OR r.outcome<>'ACCEPTED' OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Listing' AND id=r.resource_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Listing" WHERE id=r.resource_id AND seller_id=c.owner_id AND variant_id=c.variant AND version=r.result_version)
   OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='ADJUSTMENT' THEN
  IF r.resource_kind<>'StockAdjustment' OR r.resource_id<>c.proposed_receipt OR r.result_version<>1 OR r.outcome<>'ACCEPTED'
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='StockAdjustment' AND id=r.resource_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."StockAdjustment" WHERE id=r.resource_id AND user_id=c.owner_id AND actor_id=c.actor AND created_receipt_id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='OUTBOX' THEN
  IF r.resource_kind<>'Outbox' OR r.resource_id<>c.proposed_receipt OR r.result_version<>1 OR r.outcome<>'ACCEPTED' OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='COMPLETE' THEN
  IF r.resource_kind<>'Reservation' OR r.resource_id<>c.target OR r.outcome<>'COMPLETED'
   OR NOT EXISTS(SELECT 1 FROM @a@."Reservation" res JOIN @g@.member_row m ON m.xid=c.xid AND m.relation_name='Reservation' AND m.id=res.id WHERE res.id=c.target AND res.status='COMPLETED' AND res.version=r.result_version AND res.version::bigint=m.initial_version::bigint+1)
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Transfer' AND id=c.proposed_receipt)
   OR NOT EXISTS(SELECT 1 FROM @a@."Transfer" WHERE id=c.proposed_receipt AND reservation_id=c.target AND created_receipt_id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Lot" WHERE source_tx_id=c.proposed_receipt AND user_id=c.buyer)
   OR NOT EXISTS(SELECT 1 FROM @a@."LedgerEntry" WHERE transfer_id=c.proposed_receipt AND reservation_id=c.target)
   OR NOT EXISTS(SELECT 1 FROM @a@."SaleAllocation" WHERE transfer_id=c.proposed_receipt)
   OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt)
   OR EXISTS(SELECT 1 FROM @a@."ReservationAllocation" p JOIN @g@.member_row m ON m.xid=c.xid AND m.relation_name='Lot' AND m.id=p.lot_id
    JOIN @a@."Lot" l ON l.id=p.lot_id WHERE p.reservation_id=c.target AND p.revision_id=c.revision_id
    AND (l.quantity<>m.initial_quantity-p.quantity OR l.version<>m.initial_version+1))
   OR EXISTS(SELECT 1 FROM @g@.member_stock m WHERE m.xid=c.xid AND NOT EXISTS(SELECT 1 FROM @a@."StockVersion" s WHERE s.user_id=m.owner_id AND s.variant_id=m.variant AND s.version=m.initial_version+1)) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSE RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unknown mutation recipe'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
CREATE OR REPLACE FUNCTION @j@.lease_v1(action text,k text,s text,expected_run uuid,expected_fence bigint,seconds integer) RETURNS TABLE(job_id uuid,run_id uuid,fence bigint)
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE row @a@."WorkerJob"; jid uuid; xid_now xid8:=pg_catalog.pg_current_xact_id(); tuple jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF seconds IS NULL OR seconds NOT BETWEEN 1 AND 60 OR action IS NULL OR action NOT IN ('CLAIM','RENEW','TAKEOVER')
  OR NOT EXISTS(SELECT 1 FROM @j@.capability WHERE login=session_user AND kind=k AND source=s)
  OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=xid_now) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=xid_now) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job capability denied'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('job:'||k||':'||s,2));
 SELECT p.job_id INTO jid FROM @j@.partition p WHERE kind=k AND source=s;
 IF jid IS NOT NULL THEN SELECT * INTO row FROM @a@."WorkerJob" WHERE id=jid FOR UPDATE; END IF;
 IF action='CLAIM' THEN
  IF jid IS NOT NULL OR EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE kind=k AND source=s) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job already claimed'; END IF;
  jid:=pg_catalog.gen_random_uuid();
  tuple:=pg_catalog.jsonb_build_object('id',jid,'kind',k,'source',s,'run_id',pg_catalog.gen_random_uuid(),'cursor',NULL,'lease_until',pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>seconds),'fence',1,'status','RUNNING','retries',0,'attempts',1,'attempted_count',0,'accepted_count',0,'quarantine_count',0,'retried_count',0,'snapshot_version',NULL,'mapping_version',NULL,'code_version',NULL,'last_error',NULL,'started_at',pg_catalog.clock_timestamp(),'completed_at',NULL);
 ELSE
  IF row.id IS NULL OR row.status<>'RUNNING' OR (action='RENEW' AND (row.run_id IS DISTINCT FROM expected_run OR row.fence IS DISTINCT FROM expected_fence OR row.lease_until<=pg_catalog.clock_timestamp()))
   OR (action='TAKEOVER' AND row.lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  IF action='TAKEOVER' THEN row.run_id:=pg_catalog.gen_random_uuid(); row.fence:=row.fence+1; row.attempts:=row.attempts+1; END IF;
  row.lease_until:=pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>seconds);
  tuple:=pg_catalog.to_jsonb(row);
 END IF;
 SET CONSTRAINTS @j@.guard_job_lifecycle DEFERRED;
 INSERT INTO @j@.context(xid,backend,login,phase,operation,ticket) VALUES(xid_now,pg_catalog.pg_backend_pid(),session_user,'JOB_LOCKED',CASE WHEN action='CLAIM' THEN 'INSERT' ELSE 'UPDATE' END,tuple);
 IF action='CLAIM' THEN
  INSERT INTO @j@.partition VALUES(k,s,jid);
  INSERT INTO @a@."WorkerJob" SELECT (pg_catalog.jsonb_populate_record(NULL::@a@."WorkerJob",tuple)).*;
 ELSE
  UPDATE @a@."WorkerJob" SET run_id=(tuple->>'run_id')::uuid,fence=(tuple->>'fence')::bigint,attempts=(tuple->>'attempts')::integer,lease_until=(tuple->>'lease_until')::timestamptz WHERE id=jid;
 END IF;
 UPDATE @j@.context SET phase='JOB_SEALED' WHERE xid=xid_now AND ticket IS NULL AND admitted;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job ticket not consumed'; END IF;
 RETURN QUERY SELECT w.id,w.run_id,w.fence FROM @a@."WorkerJob" w WHERE w.id=jid;
END $fn$;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
COMMIT;
