import 'server-only';
import type { DeletionEnvelopeWriter, RetainedCiphertext } from './projection.js';
import { requireAuthorityDependency, type AuthorityDependency, type AuthorityOptions } from './key-deadline.js';

// An external authenticated-envelope service, NOT supplied by key scheduling.
// Binding includes subject, opaque evidence id, schema version and key reference.
export interface RetentionEnvelopeBackend extends AuthorityDependency, DeletionEnvelopeWriter {
 // Transfers the returned view for immediate copying and best-effort overwrite.
 // The backend must not depend on retaining these bytes. RetentionService owns
 // a separate native copy; backend aliases/copies and JS cryptographic erasure
 // cannot be controlled or guaranteed by this interface.
 open(evidence:RetainedCiphertext,schemaVersion:1):Promise<Uint8Array>;
 verifyInventory(subject:string,keyRefs:readonly string[]):Promise<boolean>;
}
const unavailable=async():Promise<never>=>{throw new Error('RETENTION_ENVELOPE_UNAVAILABLE');};
export const unavailableRetentionEnvelopeBackend:RetentionEnvelopeBackend=Object.freeze({
 evidence:'UNAVAILABLE',readiness:unavailable,seal:unavailable,open:unavailable,verifyInventory:unavailable,
});
// Pass this writer to PgDeletionRepository. No local encryption or key material.
export class RetentionEnvelopeWriter implements DeletionEnvelopeWriter {
 constructor(private readonly backend:RetentionEnvelopeBackend=unavailableRetentionEnvelopeBackend,private readonly options:AuthorityOptions={}) {}
 async seal(subject:string,opaque:string,version:1,plaintext:Uint8Array) {
  await requireAuthorityDependency(this.backend,this.options);
  const sealed=await this.backend.seal(subject,opaque,version,plaintext);
  if(!sealed.key_ref || sealed.key_ref.length>512 || sealed.encrypted_payload.byteLength<1 || sealed.encrypted_payload.byteLength>1048576) throw new Error('INVALID_RETENTION_ENVELOPE');
  return sealed;
 }
}
