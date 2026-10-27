-- Initial r4 relational contracts. SQL-only constraints are authoritative; never db-push over them.
CREATE TYPE "GameCode" AS ENUM ('MTG','POKEMON','GA','RIFTBOUND','LORCANA');
CREATE TYPE "Condition" AS ENUM ('NM','LP','MP','HP','DAMAGED');
CREATE TYPE "CostProvenance" AS ENUM ('UNKNOWN','RECORDED_ZERO','RECORDED');
CREATE TYPE "ReservationStatus" AS ENUM ('PENDING','PROCESSING','COMPLETED','CANCELLED');
CREATE TYPE "ListingStatus" AS ENUM ('ACTIVE','CLOSED');
CREATE TYPE "PrincipalKind" AS ENUM ('USER','WORKER');
CREATE FUNCTION valid_cost(c bigint, p "CostProvenance") RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT (p='UNKNOWN' AND c IS NULL) OR (p='RECORDED_ZERO' AND c IS NOT NULL AND c=0)
 OR (p='RECORDED' AND c IS NOT NULL AND c>0 AND c<=1000000000)
$$;
CREATE TABLE "Game" (code "GameCode" PRIMARY KEY, display_name text NOT NULL);
INSERT INTO "Game" VALUES ('MTG','Magic: The Gathering'),('POKEMON','Pokémon'),('GA','Grand Archive'),('RIFTBOUND','Riftbound'),('LORCANA','Disney Lorcana');
CREATE TABLE "Card" (id uuid PRIMARY KEY, game_code "GameCode" NOT NULL REFERENCES "Game", name text NOT NULL,
 gameplay_fields jsonb NOT NULL DEFAULT '{}', UNIQUE(game_code,name), UNIQUE(id,game_code));
CREATE TABLE "Printing" (id uuid PRIMARY KEY, card_id uuid NOT NULL REFERENCES "Card", set_code text NOT NULL,
 collector_number text NOT NULL, language text NOT NULL CHECK(language='en'), release_date date,
 is_promo boolean NOT NULL DEFAULT false, faces jsonb NOT NULL DEFAULT '[]',
 UNIQUE(card_id,set_code,collector_number,language), UNIQUE(id,language));
CREATE TABLE "Variant" (id uuid PRIMARY KEY, printing_id uuid NOT NULL, finish text NOT NULL CHECK(length(finish)>0),
 language text NOT NULL CHECK(language='en'), FOREIGN KEY(printing_id,language) REFERENCES "Printing"(id,language),
 UNIQUE(printing_id,finish,language));
CREATE TABLE "SourceIdentity" (game_code "GameCode" NOT NULL REFERENCES "Game", source text NOT NULL, source_id text NOT NULL,
 target_kind text NOT NULL CHECK(target_kind IN ('CARD','PRINTING','VARIANT')), target_id uuid NOT NULL,
 PRIMARY KEY(game_code,source,source_id), CHECK(length(source)>0 AND length(source_id)>0));
CREATE TABLE "Quarantine" (id uuid PRIMARY KEY, game_code "GameCode" NOT NULL REFERENCES "Game", source text NOT NULL,
 source_id text NOT NULL, reason text NOT NULL, payload_ref text, mapping_version text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE "User" (id uuid PRIMARY KEY, email_norm text UNIQUE, auth_provider text,
 google_sub text UNIQUE, password_hash text, disabled_at timestamptz, operator boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE "Session" (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES "User", token_hash text NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL, revoked_at timestamptz);
CREATE TABLE "AuthToken" (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES "User", kind text NOT NULL CHECK(kind IN ('VERIFY','RESET','OIDC')),
 token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, consumed_at timestamptz);
CREATE TABLE "UserProfile" (user_id uuid PRIMARY KEY REFERENCES "User", display_name text NOT NULL,
 contacts jsonb NOT NULL DEFAULT '{}', contact_visibility jsonb NOT NULL DEFAULT '{}');
CREATE TABLE "ShareSetting" (user_id uuid PRIMARY KEY REFERENCES "User", profile_public boolean NOT NULL DEFAULT false,
 inventory_public boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE "PreferredGame" (user_id uuid PRIMARY KEY REFERENCES "User", game_code "GameCode" REFERENCES "Game");
CREATE TABLE "MutationPrincipal" (id uuid PRIMARY KEY, kind "PrincipalKind" NOT NULL,
 user_id uuid UNIQUE REFERENCES "User", service_name text UNIQUE,
 CHECK ((kind='USER' AND user_id IS NOT NULL AND service_name IS NULL) OR
 (kind='WORKER' AND user_id IS NULL AND service_name IN ('auto-transfer.v1','disable-cleanup.v1','ingestion.v1','deletion.v1'))));
CREATE TABLE "MutationReceipt" (id uuid PRIMARY KEY, principal_id uuid NOT NULL REFERENCES "MutationPrincipal",
 command text NOT NULL CHECK(command ~ '^[A-Za-z][A-Za-z0-9]*[.]v[1-9][0-9]*$'),
 client_key text NOT NULL CHECK(octet_length(client_key) BETWEEN 1 AND 128),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[0-9a-f]{64}$'), resource_kind text NOT NULL,
 resource_id uuid NOT NULL, result_version integer NOT NULL CHECK(result_version>=0), outcome text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(principal_id,command,client_key));
CREATE TABLE "StockVersion" (user_id uuid NOT NULL REFERENCES "User", variant_id uuid NOT NULL REFERENCES "Variant",
 version integer NOT NULL DEFAULT 0 CHECK(version>=0), PRIMARY KEY(user_id,variant_id));
CREATE TABLE "VariantPolicy" (user_id uuid NOT NULL REFERENCES "User", game_code "GameCode" NOT NULL REFERENCES "Game",
 keep_default integer NOT NULL CHECK(keep_default BETWEEN 0 AND 1000000), PRIMARY KEY(user_id,game_code));
CREATE TABLE "KeepOverride" (user_id uuid NOT NULL REFERENCES "User", variant_id uuid NOT NULL REFERENCES "Variant",
 keep integer CHECK(keep BETWEEN 0 AND 1000000), PRIMARY KEY(user_id,variant_id));
CREATE TABLE "Lot" (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES "User", variant_id uuid NOT NULL REFERENCES "Variant",
 condition "Condition" NOT NULL, quantity integer NOT NULL CHECK(quantity BETWEEN 0 AND 1000000),
 unit_cost_cents bigint, cost_provenance "CostProvenance" NOT NULL, cost_version integer NOT NULL DEFAULT 0 CHECK(cost_version>=0),
 acquired_at timestamptz NOT NULL, fifo_tie_id uuid NOT NULL, source_tx_id uuid UNIQUE,
 version integer NOT NULL DEFAULT 0 CHECK(version>=0), CHECK(valid_cost(unit_cost_cents,cost_provenance)),
 UNIQUE(id,user_id,variant_id,condition));
CREATE TABLE "PricePoint" (id uuid PRIMARY KEY, variant_id uuid NOT NULL REFERENCES "Variant", source text NOT NULL,
 currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'), quote_type text NOT NULL, source_scope text NOT NULL CHECK(length(source_scope)>0),
 value_cents bigint CHECK(value_cents BETWEEN 0 AND 1000000000), as_of timestamptz NOT NULL, ingested_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(variant_id,source,currency,quote_type,as_of));
CREATE TABLE "Listing" (id uuid PRIMARY KEY, seller_id uuid NOT NULL REFERENCES "User", variant_id uuid NOT NULL REFERENCES "Variant",
 condition "Condition" NOT NULL, quantity integer NOT NULL CHECK(quantity BETWEEN 0 AND 1000000),
 unit_price_cents bigint NOT NULL CHECK(unit_price_cents BETWEEN 0 AND 1000000000), currency text NOT NULL DEFAULT 'USD' CHECK(currency='USD'),
 location text, note text, status "ListingStatus" NOT NULL, version integer NOT NULL DEFAULT 0 CHECK(version>=0),
 CHECK(status='ACTIVE' OR quantity=0), UNIQUE(id,seller_id,variant_id,condition));
CREATE TABLE "ListingPhoto" (id uuid PRIMARY KEY, listing_id uuid NOT NULL REFERENCES "Listing", object_key text NOT NULL UNIQUE,
 position integer NOT NULL CHECK(position BETWEEN 0 AND 14), label text NOT NULL, UNIQUE(listing_id,position));
CREATE TABLE "Conversation" (id uuid PRIMARY KEY, listing_id uuid NOT NULL REFERENCES "Listing", buyer_id uuid NOT NULL REFERENCES "User",
 seller_id uuid NOT NULL REFERENCES "User", CHECK(buyer_id<>seller_id), UNIQUE(listing_id,buyer_id));
CREATE TABLE "Message" (id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES "Conversation", sender_id uuid REFERENCES "User",
 kind text NOT NULL, body text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,conversation_id));
CREATE TABLE "ReadWatermark" (user_id uuid NOT NULL REFERENCES "User", conversation_id uuid NOT NULL REFERENCES "Conversation",
 last_read_message_id uuid NOT NULL, PRIMARY KEY(user_id,conversation_id),
 FOREIGN KEY(last_read_message_id,conversation_id) REFERENCES "Message"(id,conversation_id));
CREATE TABLE "Reservation" (id uuid PRIMARY KEY, listing_id uuid NOT NULL, buyer_id uuid NOT NULL REFERENCES "User", seller_id uuid NOT NULL REFERENCES "User",
 variant_id uuid NOT NULL REFERENCES "Variant", condition "Condition" NOT NULL,
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000), agreed_unit_price_cents bigint NOT NULL CHECK(agreed_unit_price_cents BETWEEN 0 AND 1000000000),
 status "ReservationStatus" NOT NULL, sold_at timestamptz NOT NULL, due_at timestamptz NOT NULL,
 completed_at timestamptz, completed_cause text, cancellation_reason text,
 original_revision_id uuid NOT NULL, current_revision_id uuid NOT NULL,
 created_receipt_id uuid NOT NULL UNIQUE REFERENCES "MutationReceipt", version integer NOT NULL DEFAULT 0 CHECK(version>=0),
 CHECK(buyer_id<>seller_id), CHECK(due_at=sold_at+interval '720 hours'),
 CHECK((status='COMPLETED')=(completed_at IS NOT NULL AND completed_cause IS NOT NULL)),
 FOREIGN KEY(listing_id,seller_id,variant_id,condition) REFERENCES "Listing"(id,seller_id,variant_id,condition),
 UNIQUE(id,seller_id,variant_id,condition), UNIQUE(id,current_revision_id));
CREATE TABLE "CostCorrection" (id uuid PRIMARY KEY, lot_id uuid NOT NULL REFERENCES "Lot", before_cents bigint, after_cents bigint,
 before_provenance "CostProvenance" NOT NULL, after_provenance "CostProvenance" NOT NULL,
 prior_cost_version integer NOT NULL CHECK(prior_cost_version>=0), reason text NOT NULL CHECK(length(reason)>0), actor_id uuid NOT NULL REFERENCES "User",
 created_at timestamptz NOT NULL DEFAULT now(), created_receipt_id uuid NOT NULL UNIQUE REFERENCES "MutationReceipt",
 CHECK(valid_cost(before_cents,before_provenance)), CHECK(valid_cost(after_cents,after_provenance)));
CREATE TABLE "ReservationRevision" (id uuid PRIMARY KEY, reservation_id uuid NOT NULL REFERENCES "Reservation",
 revision_no integer NOT NULL CHECK(revision_no>0), quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
 agreed_unit_price_cents bigint NOT NULL CHECK(agreed_unit_price_cents BETWEEN 0 AND 1000000000),
 effective_cost_total_cents bigint NOT NULL CHECK(effective_cost_total_cents>=0), recorded_quantity integer NOT NULL CHECK(recorded_quantity>=0),
 defaulted_quantity integer NOT NULL CHECK(defaulted_quantity>=0), actor_id uuid NOT NULL REFERENCES "User", cause text NOT NULL,
 prior_revision_id uuid, cost_correction_id uuid REFERENCES "CostCorrection", accepted_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(reservation_id,revision_no), UNIQUE(reservation_id,id),
 FOREIGN KEY(reservation_id,prior_revision_id) REFERENCES "ReservationRevision"(reservation_id,id),
 CHECK((revision_no=1)=(prior_revision_id IS NULL)), CHECK(recorded_quantity+defaulted_quantity=quantity));
ALTER TABLE "Reservation" ADD CONSTRAINT reservation_original_revision_fk FOREIGN KEY(id,original_revision_id)
 REFERENCES "ReservationRevision"(reservation_id,id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "Reservation" ADD CONSTRAINT reservation_current_revision_fk FOREIGN KEY(id,current_revision_id)
 REFERENCES "ReservationRevision"(reservation_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE "ReservationAllocation" (id uuid PRIMARY KEY, reservation_id uuid NOT NULL, revision_id uuid NOT NULL, lot_id uuid NOT NULL,
 seller_id uuid NOT NULL, variant_id uuid NOT NULL, condition "Condition" NOT NULL, ordinal integer NOT NULL CHECK(ordinal>0),
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000), source_unit_cost_cents bigint, cost_provenance "CostProvenance" NOT NULL,
 effective_unit_cost_cents bigint NOT NULL, defaulted boolean NOT NULL, lot_cost_version integer NOT NULL CHECK(lot_cost_version>=0),
 lot_version_at_accept integer NOT NULL CHECK(lot_version_at_accept>=0),
 FOREIGN KEY(reservation_id,revision_id) REFERENCES "ReservationRevision"(reservation_id,id),
 FOREIGN KEY(lot_id,seller_id,variant_id,condition) REFERENCES "Lot"(id,user_id,variant_id,condition),
 FOREIGN KEY(reservation_id,seller_id,variant_id,condition) REFERENCES "Reservation"(id,seller_id,variant_id,condition),
 CHECK(valid_cost(source_unit_cost_cents,cost_provenance)),
 CHECK(effective_unit_cost_cents=coalesce(source_unit_cost_cents,0) AND defaulted=(cost_provenance='UNKNOWN')),
 UNIQUE(revision_id,lot_id), UNIQUE(revision_id,ordinal));
CREATE TABLE "Transfer" (id uuid PRIMARY KEY, reservation_id uuid NOT NULL UNIQUE REFERENCES "Reservation", reservation_revision_id uuid NOT NULL,
 from_user_id uuid NOT NULL REFERENCES "User", to_user_id uuid NOT NULL REFERENCES "User", variant_id uuid NOT NULL REFERENCES "Variant",
 condition "Condition" NOT NULL, quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
 buyer_cost_cents bigint NOT NULL CHECK(buyer_cost_cents BETWEEN 0 AND 1000000000), completed_cause text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), created_receipt_id uuid NOT NULL UNIQUE REFERENCES "MutationReceipt",
 FOREIGN KEY(reservation_id,reservation_revision_id) REFERENCES "ReservationRevision"(reservation_id,id), CHECK(from_user_id<>to_user_id));
ALTER TABLE "Lot" ADD CONSTRAINT lot_source_transfer_fk FOREIGN KEY(source_tx_id) REFERENCES "Transfer"(id);
CREATE TABLE "SaleAllocation" (id uuid PRIMARY KEY, transfer_id uuid NOT NULL REFERENCES "Transfer", reservation_allocation_id uuid NOT NULL UNIQUE REFERENCES "ReservationAllocation",
 lot_id uuid NOT NULL REFERENCES "Lot", variant_id uuid NOT NULL REFERENCES "Variant", condition "Condition" NOT NULL,
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000), source_unit_cost_cents bigint, cost_provenance "CostProvenance" NOT NULL,
 effective_unit_cost_cents bigint NOT NULL, defaulted boolean NOT NULL,
 CHECK(valid_cost(source_unit_cost_cents,cost_provenance)),
 CHECK(effective_unit_cost_cents=coalesce(source_unit_cost_cents,0) AND defaulted=(cost_provenance='UNKNOWN')),
 UNIQUE(transfer_id,lot_id));
CREATE TABLE "LedgerEntry" (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES "User", kind text NOT NULL,
 variant_id uuid NOT NULL REFERENCES "Variant", condition "Condition" NOT NULL, quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
 proceeds_cents bigint NOT NULL, cost_cents bigint NOT NULL CHECK(cost_cents>=0), gross_cents bigint NOT NULL,
 reservation_id uuid REFERENCES "Reservation", transfer_id uuid REFERENCES "Transfer", created_at timestamptz NOT NULL DEFAULT now(),
 evidence jsonb NOT NULL DEFAULT '{}', CHECK(gross_cents=proceeds_cents-cost_cents), UNIQUE(transfer_id,user_id,kind));
CREATE TABLE "FinancialCorrection" (id uuid PRIMARY KEY, ledger_entry_id uuid NOT NULL REFERENCES "LedgerEntry", before jsonb NOT NULL,
 after jsonb NOT NULL, reason text NOT NULL CHECK(length(reason)>0), actor_id uuid NOT NULL REFERENCES "User", created_at timestamptz NOT NULL DEFAULT now(),
 created_receipt_id uuid NOT NULL UNIQUE REFERENCES "MutationReceipt");
CREATE TABLE "StockAdjustment" (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES "User", kind text NOT NULL CHECK(kind IN ('REMOVE','TRIM','RECLASSIFY')),
 reason text NOT NULL, actor_id uuid NOT NULL REFERENCES "User", created_at timestamptz NOT NULL DEFAULT now(),
 created_receipt_id uuid NOT NULL UNIQUE REFERENCES "MutationReceipt");
CREATE TABLE "StockAdjustmentAllocation" (adjustment_id uuid NOT NULL REFERENCES "StockAdjustment", lot_id uuid NOT NULL REFERENCES "Lot",
 variant_id uuid NOT NULL REFERENCES "Variant", condition "Condition" NOT NULL, quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
 source_unit_cost_cents bigint, cost_provenance "CostProvenance" NOT NULL, CHECK(valid_cost(source_unit_cost_cents,cost_provenance)), PRIMARY KEY(adjustment_id,lot_id));
CREATE TABLE "Review" (id uuid PRIMARY KEY, reservation_id uuid NOT NULL REFERENCES "Reservation", reviewer_id uuid NOT NULL REFERENCES "User",
 rating integer NOT NULL CHECK(rating BETWEEN 1 AND 5), body text, UNIQUE(reservation_id,reviewer_id));
CREATE TABLE "Reference" (id uuid PRIMARY KEY, author_id uuid NOT NULL REFERENCES "User", subject_id uuid NOT NULL REFERENCES "User", body text,
 CHECK(author_id<>subject_id));
CREATE TABLE "Report" (id uuid PRIMARY KEY, reporter_id uuid REFERENCES "User", target_kind text NOT NULL, target_id uuid NOT NULL,
 reason text NOT NULL, status text NOT NULL);
CREATE TABLE "ModerationAction" (id uuid PRIMARY KEY, report_id uuid NOT NULL REFERENCES "Report", operator_id uuid REFERENCES "User",
 action text NOT NULL, effect text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE "WorkerJob" (id uuid PRIMARY KEY, kind text NOT NULL, source text NOT NULL, run_id uuid NOT NULL, cursor text,
 lease_until timestamptz, fence bigint NOT NULL DEFAULT 0 CHECK(fence>=0), status text NOT NULL,
 retries integer NOT NULL DEFAULT 0 CHECK(retries BETWEEN 0 AND 5), attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 attempted_count integer NOT NULL DEFAULT 0 CHECK(attempted_count>=0), accepted_count integer NOT NULL DEFAULT 0 CHECK(accepted_count>=0),
 quarantine_count integer NOT NULL DEFAULT 0 CHECK(quarantine_count>=0), retried_count integer NOT NULL DEFAULT 0 CHECK(retried_count>=0),
 snapshot_version text, mapping_version text, code_version text, last_error text, started_at timestamptz, completed_at timestamptz,
 UNIQUE(kind,source,run_id));
CREATE UNIQUE INDEX worker_active_partition ON "WorkerJob"(kind,source) WHERE status='RUNNING';
CREATE TABLE "Outbox" (id uuid PRIMARY KEY, event_type text NOT NULL, payload jsonb NOT NULL, effect_type text NOT NULL,
 effect_id uuid NOT NULL, event_ordinal integer NOT NULL CHECK(event_ordinal>=0), status text NOT NULL,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), UNIQUE(effect_type,effect_id,event_type,event_ordinal));
-- Subject compartment intentionally contains no plaintext identity or finance fields.
-- B8 owns bounded projection/purge migrations and external nonrewindable key integration.
CREATE TABLE "DeletionRecord" (subject_id uuid PRIMARY KEY REFERENCES "User", effective_deleted_at timestamptz, purge_at timestamptz,
 phase text NOT NULL CHECK(phase IN ('DISABLED','PROJECTING','RECONCILING','DELETED_COMPLETE','PURGED')),
 cursor text, attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), fence bigint NOT NULL DEFAULT 0,
 CHECK((phase IN ('DELETED_COMPLETE','PURGED'))=(effective_deleted_at IS NOT NULL AND purge_at IS NOT NULL)),
 CHECK(purge_at IS NULL OR purge_at=(effective_deleted_at AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC'));
CREATE TABLE "RetainedEvidence" (subject_id uuid NOT NULL REFERENCES "DeletionRecord", evidence_kind text NOT NULL,
 opaque_evidence_id uuid NOT NULL, encrypted_payload bytea NOT NULL, key_ref text NOT NULL, purge_at timestamptz NOT NULL,
 PRIMARY KEY(subject_id,evidence_kind,opaque_evidence_id));
CREATE INDEX lot_fifo ON "Lot"(user_id,variant_id,condition,acquired_at,fifo_tie_id,id);
CREATE INDEX listing_stock ON "Listing"(seller_id,variant_id,condition,status);
CREATE INDEX reservation_pins ON "Reservation"(seller_id,variant_id,condition,status,current_revision_id);
CREATE INDEX reservation_buyer ON "Reservation"(buyer_id,status,id);
CREATE INDEX reservation_seller ON "Reservation"(seller_id,status,id);
CREATE INDEX reservation_due ON "Reservation"(due_at,id) WHERE status='PENDING';
CREATE INDEX allocation_lot ON "ReservationAllocation"(lot_id,revision_id);
CREATE INDEX price_current ON "PricePoint"(variant_id,currency,quote_type,as_of DESC);
CREATE INDEX printing_set ON "Printing"(set_code);
CREATE INDEX retained_cutoff ON "RetainedEvidence"(purge_at);
