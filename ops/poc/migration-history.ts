import assert from 'node:assert/strict';

// Accepted full history, not a count inferred from the database under test.
// Append a reviewed identity when accepting a new forward-only migration.
export const acceptedMigrations = [
  '202610250001_initial',
  '202610250002_invariants',
  '202610250003_orm_composite_keys',
  '202610250004_receipt_and_dependency_guards',
  '202610260005_writer_function_contract',
  '202610260006_transaction_admission',
  '202610260007_complete_admission',
  '202610260008_worker_fences',
  '202610260009_review_corrections',
  '202610260010_identity_bootstrap',
  '202610260011_subject_bootstrap',
  '202610260012_terminal_version_stages',
  '202610260013_deal_foundation',
  '202610260014_cost_foundation',
  '202610260015_cleanup_foundation',
  '202610260016_inventory_admission',
  '202610270017_deals_admission',
  '202610270018_auth_lifecycle',
  '202610270019_adjust_capacity_repair',
  '202610270020_listingphoto_admission',
  '202610270021_social_admission',
  '202610270022_ingestion_admission',
  '202610270023_photoupload_lifecycle',
  '202610280024_disable_cleanup_handover',
  '202610290025_deletion_compaction',
  '202610290026_listingphoto_position_deferrable',
  '202610290027_listingphoto_cleanup_enqueue',
  '202611250028_photo_pending_retirement',
  '202611280029_catalogue_query_indexes',
  '202612020030_tcgcsv_ingestion',
] as const;

type MigrationRow = {
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
};

export function assertAcceptedMigrationHistory(rows: readonly MigrationRow[]): void {
  assert.deepEqual(rows.map(row => row.migration_name).sort(), [...acceptedMigrations], 'Unexpected PoC migration identities');
  for (const row of rows) {
    assert.ok(row.finished_at, `Unfinished PoC migration: ${row.migration_name}`);
    assert.equal(row.rolled_back_at, null, `Rolled-back PoC migration: ${row.migration_name}`);
  }
}
