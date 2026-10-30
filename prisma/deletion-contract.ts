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
 'retention_claim_cleanup_v1(integer)', 'retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text)',
] as const;
export const deletionInternals = [
 'deletion_write_v1(text,jsonb,jsonb)', 'deletion_enter_v1(uuid,uuid,bigint,bigint,text,uuid[])',
 'deletion_facts_v1(uuid,integer)', 'deletion_inventory_v1(uuid)', 'deletion_lifecycle_v1()', 'deletion_forget_v1(uuid[])',
] as const;
export const deletionPredicate = 'deletion_ticket_v1(text,text,jsonb,jsonb)';
