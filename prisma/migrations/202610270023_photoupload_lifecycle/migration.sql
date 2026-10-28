-- B5 corrections: durable photo upload lifecycle for ListingPhoto.
-- Forward-only; 001-022 remain byte-identical (021=B6 social, 022=B7 catalogue,
-- both merged elsewhere). This migration ONLY adds nullable columns to the
-- EXISTING ListingPhoto table (no rewrite of existing rows, no other table or
-- column touched, no constraint/type/index change beyond the added columns):
--   - etag / byte_size / finalized_at: the frozen facts established at finalize
--     (object version/ETag binding + exact byte size);
--   - upload_token_hash / upload_token_expires_at / upload_token_consumed_at /
--     upload_revoked_at: the single outstanding upload capability per photo.
-- The existing 020 LISTING-recipe admission (INSERT requires NEW.id = the
-- proposed receipt + Listing membership; UPDATE requires immutable id/
-- listing_id/object_key) and the seal already admit the presign INSERT and
-- finalize/revoke UPDATE this service performs; no routine body changes, so the
-- frozen function-body contract and its drift assertion are unchanged.
BEGIN;
ALTER TABLE "ListingPhoto"
  ADD COLUMN "etag" text,
  ADD COLUMN "byte_size" bigint,
  ADD COLUMN "finalized_at" timestamptz,
  ADD COLUMN "upload_token_hash" text,
  ADD COLUMN "upload_token_expires_at" timestamptz,
  ADD COLUMN "upload_token_consumed_at" timestamptz,
  ADD COLUMN "upload_revoked_at" timestamptz;
COMMIT;
