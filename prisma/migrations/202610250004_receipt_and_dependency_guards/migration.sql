-- Receipt UUIDs exist in the SAME atomic command, but effect insertion may precede receipt insertion.
-- No durable placeholder/in-progress receipt is necessary.
DO $$ DECLARE c record; BEGIN
 FOR c IN SELECT conrelid::regclass rel, conname FROM pg_constraint
 WHERE contype='f' AND confrelid='"MutationReceipt"'::regclass LOOP
  EXECUTE format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',c.rel,c.conname);
 END LOOP;
END $$;
ALTER TABLE "MutationPrincipal" DROP CONSTRAINT "MutationPrincipal_check";
ALTER TABLE "MutationPrincipal" ADD CHECK(
 (kind='USER' AND user_id IS NOT NULL AND service_name IS NULL) OR
 (kind='WORKER' AND user_id IS NULL AND service_name IS NOT NULL AND
 service_name IN ('auto-transfer.v1','disable-cleanup.v1','ingestion.v1','deletion.v1')));
CREATE FUNCTION validate_source_targets_final() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM "SourceIdentity" s WHERE NOT EXISTS(
  SELECT 1 FROM "Card" c WHERE c.game_code=s.game_code AND
  ((s.target_kind='CARD' AND c.id=s.target_id) OR
   (s.target_kind='PRINTING' AND EXISTS(SELECT 1 FROM "Printing" p WHERE p.id=s.target_id AND p.card_id=c.id)) OR
   (s.target_kind='VARIANT' AND EXISTS(SELECT 1 FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id WHERE v.id=s.target_id AND p.card_id=c.id))))) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='source target missing or different game';
 END IF;
 RETURN NULL;
END $$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['SourceIdentity','Card','Printing','Variant'] LOOP
  EXECUTE format('CREATE CONSTRAINT TRIGGER validate_source_targets_final AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_source_targets_final()',t);
 END LOOP;
END $$;
CREATE FUNCTION validate_lot_cost_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF (OLD.unit_cost_cents,OLD.cost_provenance) IS DISTINCT FROM (NEW.unit_cost_cents,NEW.cost_provenance) THEN
  IF NEW.cost_version<>OLD.cost_version+1 OR NOT EXISTS(SELECT 1 FROM "CostCorrection" c WHERE c.lot_id=NEW.id
   AND c.before_cents IS NOT DISTINCT FROM OLD.unit_cost_cents AND c.after_cents IS NOT DISTINCT FROM NEW.unit_cost_cents
   AND c.before_provenance=OLD.cost_provenance AND c.after_provenance=NEW.cost_provenance
   AND c.prior_cost_version=OLD.cost_version AND c.actor_id=NEW.user_id) THEN
   RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='remaining cost change requires matching owner audit';
  END IF;
 ELSIF NEW.cost_version<>OLD.cost_version THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='cost version cannot change without cost';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER validate_lot_cost_audit AFTER UPDATE ON "Lot" DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION validate_lot_cost_audit();
CREATE FUNCTION validate_retention_final() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM "RetainedEvidence" e JOIN "DeletionRecord" d USING(subject_id)
 WHERE e.purge_at IS DISTINCT FROM d.purge_at OR d.phase NOT IN ('DELETED_COMPLETE','PURGED')) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='retention compartment deadline mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "DeletionRecord" d WHERE d.phase IN ('DELETED_COMPLETE','PURGED') AND
 (EXISTS(SELECT 1 FROM "Reservation" r WHERE (r.seller_id=d.subject_id OR r.buyer_id=d.subject_id) AND r.status IN ('PENDING','PROCESSING'))
 OR EXISTS(SELECT 1 FROM "User" u WHERE u.id=d.subject_id AND (u.disabled_at IS NULL OR u.email_norm IS NOT NULL OR u.password_hash IS NOT NULL OR u.google_sub IS NOT NULL))
 OR EXISTS(SELECT 1 FROM "Session" s WHERE s.user_id=d.subject_id)
 OR EXISTS(SELECT 1 FROM "AuthToken" s WHERE s.user_id=d.subject_id)
 OR EXISTS(SELECT 1 FROM "UserProfile" s WHERE s.user_id=d.subject_id)
 OR EXISTS(SELECT 1 FROM "ShareSetting" s WHERE s.user_id=d.subject_id)
 OR EXISTS(SELECT 1 FROM "PreferredGame" s WHERE s.user_id=d.subject_id))) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='deletion cannot complete before access/credential/pending reconciliation';
 END IF;
 RETURN NULL;
END $$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['DeletionRecord','RetainedEvidence','Reservation','User','Session','AuthToken','UserProfile','ShareSetting','PreferredGame'] LOOP
  EXECUTE format('CREATE CONSTRAINT TRIGGER validate_retention_final AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_retention_final()',t);
 END LOOP;
END $$;
