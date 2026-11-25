// Migration025 closed entry inventory; internal row executor/context must never
// be exposed to a LOGIN. Installation remains separate from product registration.
export const deletionEntries = [
 'request_deletion_v1(uuid,uuid)', 'deletion_disable_v1(uuid,uuid,bigint,bigint)',
 'deletion_evidence_v1(uuid,uuid,bigint,bigint,integer)',
 'deletion_project_v1(uuid,uuid,bigint,bigint,integer,jsonb)',
 'deletion_cleanup_v1(uuid,uuid,bigint,bigint,integer)',
 'deletion_reconcile_v1(uuid,uuid,bigint,bigint)',
 'deletion_propose_v1(uuid,uuid,bigint,bigint)', 'deletion_finalize_v1(uuid,uuid)',
 'deletion_read_v1(uuid)', 'deletion_quarantine_v1(uuid,uuid,bigint,bigint,jsonb)',
 'detached_ack_v1(uuid,uuid,uuid,uuid,text)',
 'deletion_acquire_v1(uuid)', 'deletion_failure_v1(uuid,uuid,bigint,bigint,text)',
 'deletion_replay_v1(uuid,uuid,bigint,bigint)',
 'retention_claim_cleanup_v1(integer)', 'retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text)',
 'retention_audit_v1(uuid,uuid,uuid)', 'retention_read_v1(uuid,uuid,uuid)', 'retention_claim_journal_v1(integer)', 'retention_journal_v1(uuid)',
 'retention_ack_journal_v1(uuid,uuid,bigint,timestamp with time zone,timestamp with time zone,boolean,text)',
 'retention_register_inventory_v1(uuid,text,text,uuid,timestamp with time zone,timestamp with time zone)',
 'retention_observe_inventory_v1(uuid,bigint,boolean)', 'retention_reconcile_inventory_v1(uuid,uuid[])',
 'restore_suppress_v1(uuid,uuid,timestamp with time zone,timestamp with time zone,integer)', 'restore_finish_v1(uuid,uuid,bigint,bigint)',
 'retention_purge_v1(uuid,uuid,bigint,bigint,integer)', 'retention_abandon_staging_v1(uuid,uuid,bigint,bigint,integer)',
 'retention_inventory_state_v1(uuid)', 'retention_due_v1(integer)',
 'listing_photo_remove_enqueue_v1(uuid,uuid[])', 'listing_photo_reconcile_v1(uuid,uuid,uuid,jsonb)',
 'listing_photo_pending_retire_v1(uuid,uuid,bigint,uuid)',
 'retention_authorize_object_cleanup_v1(uuid,uuid,bigint)',
 'retention_authorize_object_cleanup_v2(uuid,uuid,bigint)',
 'retention_replay_object_cleanup_v1(uuid,bigint,uuid,text)',
 'retention_finish_pending_upload_cleanup_verified_v1(uuid,uuid,bigint)',
 'retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint)', 'retention_report_object_cleanup_v1()',
] as const;
export const deletionInternals = [
 'deletion_write_v1(text,jsonb,jsonb)', 'deletion_enter_v1(uuid,uuid,bigint,bigint,text,uuid[])',
 'deletion_facts_v1(uuid,integer)', 'deletion_inventory_v1(uuid)', 'deletion_lifecycle_v1()', 'deletion_forget_v1(uuid[])',
 'retention_enter_v1(uuid,text)',
 'retention_cutoff_v1(timestamp with time zone,timestamp with time zone)',
] as const;
export const deletionPredicate = 'deletion_ticket_v1(text,text,jsonb,jsonb)';
