-- Append-only evidence and focused final-state validators. They never acquire locks.
CREATE FUNCTION immutable_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='immutable accepted evidence'; END $$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['ReservationRevision','ReservationAllocation','Transfer','SaleAllocation','LedgerEntry','CostCorrection','FinancialCorrection','StockAdjustment','StockAdjustmentAllocation','MutationReceipt'] LOOP
  EXECUTE format('CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION immutable_evidence()',t);
 END LOOP;
END $$;
CREATE FUNCTION stable_reservation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF (OLD.id,OLD.listing_id,OLD.buyer_id,OLD.seller_id,OLD.variant_id,OLD.condition,OLD.agreed_unit_price_cents,OLD.sold_at,OLD.due_at,OLD.original_revision_id,OLD.created_receipt_id)
 IS DISTINCT FROM (NEW.id,NEW.listing_id,NEW.buyer_id,NEW.seller_id,NEW.variant_id,NEW.condition,NEW.agreed_unit_price_cents,NEW.sold_at,NEW.due_at,NEW.original_revision_id,NEW.created_receipt_id)
 OR OLD.status IN ('COMPLETED','CANCELLED') THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='immutable reservation identity or terminal truth';
 END IF;
 IF NEW.current_revision_id<>OLD.current_revision_id AND NOT EXISTS(SELECT 1 FROM "ReservationRevision" n WHERE n.id=NEW.current_revision_id AND n.reservation_id=NEW.id AND n.prior_revision_id=OLD.current_revision_id) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='current revision must advance to accepted successor';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stable_reservation BEFORE UPDATE ON "Reservation" FOR EACH ROW EXECUTE FUNCTION stable_reservation();
CREATE FUNCTION stable_lot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='UPDATE' THEN
  IF (OLD.id,OLD.user_id,OLD.variant_id,OLD.condition,OLD.acquired_at,OLD.fifo_tie_id,OLD.source_tx_id)
  IS DISTINCT FROM (NEW.id,NEW.user_id,NEW.variant_id,NEW.condition,NEW.acquired_at,NEW.fifo_tie_id,NEW.source_tx_id) THEN
   RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='immutable lot identity and FIFO';
  END IF;
 ELSE
  IF NEW.source_tx_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "Transfer" t WHERE t.id=NEW.source_tx_id
   AND t.to_user_id=NEW.user_id AND t.variant_id=NEW.variant_id AND t.condition=NEW.condition
   AND t.quantity=NEW.quantity AND t.buyer_cost_cents=NEW.unit_cost_cents AND
   NEW.cost_provenance=CASE WHEN t.buyer_cost_cents=0 THEN 'RECORDED_ZERO'::"CostProvenance" ELSE 'RECORDED'::"CostProvenance" END) THEN
   RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='buyer acquisition must copy agreed transfer';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stable_lot BEFORE INSERT OR UPDATE ON "Lot" FOR EACH ROW EXECUTE FUNCTION stable_lot();
CREATE FUNCTION validate_domain_final() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 -- Historical revisions compare to their own accepted rows, never mutable current lot cost.
 IF EXISTS(SELECT 1 FROM "ReservationRevision" r LEFT JOIN LATERAL (
  SELECT coalesce(sum(a.quantity),0) q, coalesce(sum(a.quantity::bigint*a.effective_unit_cost_cents),0) c,
  coalesce(sum(a.quantity) FILTER(WHERE a.defaulted),0) d,
  coalesce(sum(a.quantity) FILTER(WHERE NOT a.defaulted),0) k, count(*) n, max(a.ordinal) last_ordinal
  FROM "ReservationAllocation" a WHERE a.revision_id=r.id) x ON true
  WHERE r.quantity<>x.q OR r.effective_cost_total_cents<>x.c OR r.defaulted_quantity<>x.d OR r.recorded_quantity<>x.k OR x.n<>x.last_ordinal) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='accepted revision totals mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "ReservationRevision" n JOIN "ReservationRevision" p ON p.id=n.prior_revision_id WHERE n.revision_no<>p.revision_no+1)
 OR EXISTS(SELECT 1 FROM "Reservation" r JOIN "ReservationRevision" o ON o.id=r.original_revision_id JOIN "ReservationRevision" c ON c.id=r.current_revision_id
 WHERE o.revision_no<>1 OR c.quantity<>r.quantity OR c.agreed_unit_price_cents<>r.agreed_unit_price_cents OR o.agreed_unit_price_cents<>r.agreed_unit_price_cents) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='reservation revision chain mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "Lot" l JOIN LATERAL (
 SELECT sum(a.quantity) q FROM "ReservationAllocation" a JOIN "Reservation" r ON r.id=a.reservation_id AND r.current_revision_id=a.revision_id
 WHERE a.lot_id=l.id AND r.status IN ('PENDING','PROCESSING')) p ON true WHERE p.q>l.quantity)
 OR EXISTS(SELECT 1 FROM "ReservationAllocation" a JOIN "Reservation" r ON r.current_revision_id=a.revision_id
 JOIN "Lot" l ON l.id=a.lot_id WHERE r.status IN ('PENDING','PROCESSING') AND
 (a.lot_cost_version<>l.cost_version OR a.source_unit_cost_cents IS DISTINCT FROM l.unit_cost_cents OR a.cost_provenance<>l.cost_provenance)) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='active lot pin or cost mismatch';
 END IF;
 IF EXISTS(WITH owned AS (SELECT user_id,variant_id,condition,sum(quantity) q FROM "Lot" GROUP BY 1,2,3),
 pins AS (SELECT r.seller_id user_id,r.variant_id,r.condition,sum(r.quantity) q FROM "Reservation" r WHERE status IN ('PENDING','PROCESSING') GROUP BY 1,2,3),
 offers AS (SELECT seller_id user_id,variant_id,condition,sum(quantity) q FROM "Listing" WHERE status='ACTIVE' GROUP BY 1,2,3),
 keys AS (SELECT user_id,variant_id,condition FROM owned UNION SELECT user_id,variant_id,condition FROM pins UNION SELECT user_id,variant_id,condition FROM offers)
 SELECT 1 FROM keys k LEFT JOIN owned o USING(user_id,variant_id,condition) LEFT JOIN pins p USING(user_id,variant_id,condition) LEFT JOIN offers f USING(user_id,variant_id,condition)
 WHERE coalesce(o.q,0)>1000000 OR coalesce(o.q,0)<coalesce(p.q,0)+coalesce(f.q,0)) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='condition stock overcommitted';
 END IF;
 IF EXISTS(SELECT 1 FROM "Reservation" WHERE status='PROCESSING') THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='PROCESSING cannot be committed';
 END IF;
 IF EXISTS(SELECT 1 FROM "Reservation" r LEFT JOIN "Transfer" t ON t.reservation_id=r.id
 WHERE (r.status='COMPLETED')<>(t.id IS NOT NULL)) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='terminal transfer bundle required iff completed';
 END IF;
 IF EXISTS(SELECT 1 FROM "Transfer" t JOIN "Reservation" r ON r.id=t.reservation_id
 JOIN "ReservationRevision" v ON v.id=t.reservation_revision_id
 LEFT JOIN "Lot" b ON b.source_tx_id=t.id
 LEFT JOIN "LedgerEntry" e ON e.transfer_id=t.id AND e.user_id=t.from_user_id AND e.kind='SALE'
 WHERE t.reservation_revision_id<>r.current_revision_id OR t.from_user_id<>r.seller_id OR t.to_user_id<>r.buyer_id
 OR t.variant_id<>r.variant_id OR t.condition<>r.condition OR t.quantity<>r.quantity OR t.buyer_cost_cents<>r.agreed_unit_price_cents
 OR t.completed_cause<>r.completed_cause OR b.id IS NULL OR b.user_id<>t.to_user_id OR b.variant_id<>t.variant_id OR b.condition<>t.condition
 OR e.id IS NULL OR e.reservation_id IS DISTINCT FROM r.id OR e.variant_id<>t.variant_id OR e.condition<>t.condition OR e.quantity<>t.quantity
 OR e.proceeds_cents<>t.quantity::bigint*t.buyer_cost_cents OR e.cost_cents<>v.effective_cost_total_cents
 OR e.gross_cents<>e.proceeds_cents-e.cost_cents
 OR (SELECT count(*) FROM "LedgerEntry" z WHERE z.transfer_id=t.id)<>1
 OR (SELECT count(*) FROM "SaleAllocation" s WHERE s.transfer_id=t.id)<>(SELECT count(*) FROM "ReservationAllocation" a WHERE a.revision_id=t.reservation_revision_id)
 OR coalesce((SELECT sum(s.quantity) FROM "SaleAllocation" s WHERE s.transfer_id=t.id),0)<>t.quantity) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='transfer acquisition or ledger equation mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "SaleAllocation" s JOIN "Transfer" t ON t.id=s.transfer_id JOIN "ReservationAllocation" a ON a.id=s.reservation_allocation_id
 WHERE a.revision_id<>t.reservation_revision_id OR
 (s.lot_id,s.variant_id,s.condition,s.quantity,s.source_unit_cost_cents,s.cost_provenance,s.effective_unit_cost_cents,s.defaulted)
 IS DISTINCT FROM (a.lot_id,a.variant_id,a.condition,a.quantity,a.source_unit_cost_cents,a.cost_provenance,a.effective_unit_cost_cents,a.defaulted)) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='sale must copy exact accepted allocation';
 END IF;
 IF EXISTS(SELECT 1 FROM "StockAdjustmentAllocation" a JOIN "StockAdjustment" s ON s.id=a.adjustment_id JOIN "Lot" l ON l.id=a.lot_id
 WHERE (s.user_id,a.variant_id,a.condition) IS DISTINCT FROM (l.user_id,l.variant_id,l.condition)) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='adjustment stock compatibility';
 END IF;
 RETURN NULL;
END $$;
-- Every changing dependency, including delete/update, schedules a final-state read.
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['Lot','Listing','Reservation','ReservationRevision','ReservationAllocation','Transfer','SaleAllocation','LedgerEntry','CostCorrection','StockAdjustment','StockAdjustmentAllocation'] LOOP
  EXECUTE format('CREATE CONSTRAINT TRIGGER validate_domain_final AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_domain_final()',t);
 END LOOP;
END $$;
-- Polymorphic provider mapping must actually resolve inside the declared game.
CREATE FUNCTION validate_source_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM "Card" c WHERE c.game_code=NEW.game_code AND
 ((NEW.target_kind='CARD' AND c.id=NEW.target_id) OR
 (NEW.target_kind='PRINTING' AND EXISTS(SELECT 1 FROM "Printing" p WHERE p.id=NEW.target_id AND p.card_id=c.id)) OR
 (NEW.target_kind='VARIANT' AND EXISTS(SELECT 1 FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id WHERE v.id=NEW.target_id AND p.card_id=c.id)))) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='unresolved or cross-game source identity';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_source_identity BEFORE INSERT OR UPDATE ON "SourceIdentity" FOR EACH ROW EXECUTE FUNCTION validate_source_identity();
-- Read cutoff is independent of whether the physical purge worker is alive.
CREATE VIEW "ReadableRetainedEvidence" WITH (security_barrier=true) AS
 SELECT e.* FROM "RetainedEvidence" e JOIN "DeletionRecord" d USING(subject_id)
 WHERE now()<e.purge_at AND now()<d.purge_at AND d.phase='DELETED_COMPLETE';
REVOKE ALL ON "RetainedEvidence", "ReadableRetainedEvidence" FROM PUBLIC;
