-- B6 repair: transaction-atomic moderation disable handover to the existing
-- B4 disable-cleanup recipe. Historical migrations remain unchanged.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; owner_name text; grant_row record;
BEGIN
  -- The moderation User trigger runs as the dedicated guard owner. Extend only
  -- its already-approved DISABLE_USER branch: the subject is derived from the
  -- locked report target and authority is issued only to exact cleanup-command
  -- registrations. The capability write is in the same transaction as disable
  -- and session revocation, so rollback/retry is atomic and idempotent.
  SELECT pg_catalog.pg_get_functiondef(p.oid),pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base,owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='auth_admit_v1' AND p.pronargs=0;
  IF pg_catalog.strpos(base,'ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN')=0 THEN
    RAISE EXCEPTION '024 auth admit source mismatch';
  END IF;
  base:=pg_catalog.replace(base,
    'ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN',
    'IF coalesce(ok, false) THEN
      INSERT INTO '||j||'.subject_capability(login,subject_id)
      SELECT cmd.login,NEW.id FROM '||g||'.command cmd
       WHERE cmd.command=''DueDisabledCleanup.v1'' AND cmd.recipe=''DISABLE_CLEANUP'' AND cmd.revision=1
      ON CONFLICT DO NOTHING;
    END IF;
    ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.auth_admit_v1() OWNER TO %I',current_schema()||'_guard',owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.auth_admit_v1() FROM PUBLIC',current_schema()||'_guard');
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee,x.is_grantable
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
      WHERE n.nspname=current_schema()||'_guard' AND p.proname='auth_admit_v1'
        AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.auth_admit_v1() TO %I%s',current_schema()||'_guard',grant_row.grantee,CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;

  -- Bounded completion of a durable handover. The caller can consume only its
  -- own exact-command capabilities. Locking the disabled User before proving
  -- no affected PENDING reservation remains serializes against confirm/deal
  -- entry and makes partial batches resumable.
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.finish_cleanup_handover_v1(max_subjects integer) RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE subject uuid; completed integer:=0;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation')<>'read committed'
  THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
  IF max_subjects IS NULL OR max_subjects NOT BETWEEN 1 AND 100
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DueDisabledCleanup.v1' AND recipe='DISABLE_CLEANUP' AND revision=1) THEN RETURN 0; END IF;
  FOR subject IN
    SELECT c.subject_id FROM @j@.subject_capability c
     WHERE c.login=session_user ORDER BY c.subject_id LIMIT max_subjects
  LOOP
    PERFORM id FROM @a@."User" WHERE id=subject AND disabled_at IS NOT NULL FOR UPDATE;
    IF FOUND AND NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE status='PENDING' AND subject IN (seller_id,buyer_id)) THEN
      DELETE FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject;
      completed:=completed+1;
    END IF;
  END LOOP;
  RETURN completed;
END $body$;
REVOKE ALL ON FUNCTION @a@.finish_cleanup_handover_v1(integer) FROM PUBLIC;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  -- New-key enquiry receipts may refer to the already committed business
  -- identity. No social effects are allowed on this duplicate path; the first
  -- receipt and its complete bundle must already exist.
  SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema() AND p.proname='seal_message_v1';
  IF pg_catalog.strpos(base,'IF c.command=''MessageEnquire.v1'' THEN')=0 THEN RAISE EXCEPTION '024 seal message source mismatch'; END IF;
  base:=pg_catalog.replace(base,'IF c.command=''MessageEnquire.v1'' THEN',
    'IF c.command=''MessageEnquire.v1'' AND EXISTS(
       SELECT 1 FROM '||a||'."MutationReceipt" m JOIN '||a||'."Conversation" co ON co.id=m.resource_id
        JOIN '||a||'."MutationReceipt" original ON original.id=co.id
       WHERE m.id=receipt_id AND m.resource_id<>receipt_id AND m.resource_kind=''Conversation'' AND m.outcome=''ACCEPTED''
         AND co.listing_id=c.listing AND co.seller_id=c.owner_id AND co.buyer_id=c.buyer
         AND original.principal_id=c.principal AND original.command=c.command
         AND original.resource_kind=''Conversation'' AND original.resource_id=co.id AND original.outcome=''ACCEPTED'') THEN
      IF EXISTS(SELECT 1 FROM '||g||'.effect_row WHERE xid=c.xid AND relation_name IN (''Conversation'',''Message'',''ReadWatermark''))
        OR NOT EXISTS(SELECT 1 FROM '||a||'."Message" m JOIN '||a||'."MutationReceipt" r ON r.id=m.conversation_id WHERE r.id=(SELECT resource_id FROM '||a||'."MutationReceipt" WHERE id=receipt_id) AND m.kind=''SYSTEM'' AND m.sender_id IS NULL)
      THEN RAISE EXCEPTION USING ERRCODE=''23514'',MESSAGE=''duplicate enquiry truth mismatch''; END IF;
    ELSIF c.command=''MessageEnquire.v1'' THEN');
  EXECUTE base;

  -- A committed enquiry receipt remains recoverable after its listing closes.
  -- A closed listing is admitted only for the actor's exact existing command/key
  -- slot; the kernel still verifies the canonical payload before recovery. New
  -- keys remain NOT_FOUND and cannot create a receipt or social effect.
  SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema() AND p.proname='enter_message_v1';
  IF pg_catalog.strpos(base,'WHERE l.id=listing_id AND l.status=''ACTIVE''')=0 THEN RAISE EXCEPTION '024 enter message source mismatch'; END IF;
  base:=pg_catalog.replace(base,
    'WHERE l.id=listing_id AND l.status=''ACTIVE''',
    'WHERE l.id=listing_id AND (l.status=''ACTIVE'' OR EXISTS(
       SELECT 1 FROM '||a||'."MutationReceipt" m JOIN '||a||'."MutationPrincipal" p ON p.id=m.principal_id
        WHERE p.kind=''USER'' AND p.user_id=actor_id AND m.command=cmd AND m.client_key=delivery_key))');
  EXECUTE base;

  -- Admit resolved reports only to the same principal/command/delivery slot.
  -- The kernel verifies canonical hash before finish_recovery; prepare_social
  -- still requires OPEN for every new write. Existing target locks serialize
  -- operators; no additional table privileges or lock order are introduced.
  SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema() AND p.proname='enter_moderation_v1';
  IF pg_catalog.strpos(base,'IF NOT FOUND OR rstatus<>''OPEN'' THEN')=0 THEN RAISE EXCEPTION '024 moderation source mismatch'; END IF;
  base:=pg_catalog.replace(base,'IF NOT FOUND OR rstatus<>''OPEN'' THEN',
    'IF NOT FOUND OR (rstatus<>''OPEN'' AND NOT EXISTS(SELECT 1 FROM '||a||'."MutationReceipt" m JOIN '||a||'."MutationPrincipal" p ON p.id=m.principal_id WHERE p.user_id=actor_id AND p.kind=''USER'' AND m.command=cmd AND m.client_key=delivery_key)) THEN');

  EXECUTE base;
  EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.seal_message_v1(uuid),'||a||'.enter_message_v1(text,uuid,uuid,uuid,uuid,text,text,uuid),'||a||'.enter_moderation_v1(text,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC';
END $install$;
COMMIT;
