-- R7 forward-only query indexes. No data/trigger/function/role changes.
-- Apply after 028 before measuring the bounded catalogue HTTP workload.
BEGIN;
CREATE INDEX catalogue_source_target ON "SourceIdentity"(target_kind,target_id,game_code,source) INCLUDE(source_id);
CREATE INDEX catalogue_name_order ON "Card"(name COLLATE "C",id) INCLUDE(game_code);
COMMIT;
