import { deadlineMicros, type AuthorityDependency } from '../../server/lifecycle/key-deadline.js';

export type PendingCleanupJob=Readonly<{id:string;run_id:string;fence:string;kind:string;opaque_ref:string;attempts:number}>;
export type ObjectCleanupAuthorization=
 | Readonly<{opaque_ref:string;cleanup_class:'EXISTING_OBJECT';not_before:null}>
 | Readonly<{opaque_ref:string;cleanup_class:'PENDING_UPLOAD';not_before:string}>;
export type WriterClosureEvidence=Readonly<{
 id:string;opaque_ref:string;generation:string;nonce:string;closed_at:string;
 contract:'WRITERS_CLOSED';proof:string;
}>;
export type CompleteAbsenceEvidence=Readonly<{
 id:string;kind:string;opaque_ref:string;generation:string;nonce:string;deleted:true;
 observed_at:string;contract:'COMPLETE_ABSENCE';proof:string;
}>;

export interface PendingUploadCleanupBackend extends AuthorityDependency {
 closeWriters(job:PendingCleanupJob,nonce:string):Promise<WriterClosureEvidence>;
 verifyWritersClosed(evidence:WriterClosureEvidence,job:PendingCleanupJob,nonce:string):Promise<boolean>;
 // The adapter must call reauthorize immediately before every externally admitted
 // delete. It owns the provider operation barrier; a SQL lease cannot cancel an
 // already admitted remote request.
 removePending(job:PendingCleanupJob,nonce:string,closure:WriterClosureEvidence,reauthorize:()=>Promise<void>):Promise<CompleteAbsenceEvidence>;
 verifyCompleteAbsence(evidence:CompleteAbsenceEvidence,job:PendingCleanupJob,nonce:string,closure:WriterClosureEvidence):Promise<boolean>;
}

export class PendingCleanupFailure extends Error {
 constructor(readonly classification:'UNAVAILABLE'|'INVARIANT_FAILURE',message:string) {super(message);}
}

const record=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const exact=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const text=(value:unknown):value is string=>typeof value==='string'&&value.length>0;
const timestamp=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
function timestampMicros(value:string):bigint {
 const match=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
 if(!match) throw new Error('INVALID_CLEANUP_TIME');
 const local=deadlineMicros(`${match[1]}${match[2]?`.${match[2]}`:''}Z`);
 if(match[3]==='Z') return local;
 const hours=Number(match[5]),minutes=Number(match[6]);
 if(hours>23||minutes>59) throw new Error('INVALID_CLEANUP_TIME');
 const offset=BigInt(hours*60+minutes)*60_000_000n;
 return match[4]==='+'?local-offset:local+offset;
}

export function parseObjectCleanupAuthorization(value:unknown):ObjectCleanupAuthorization {
 if(!record(value)||!exact(value,['opaque_ref','cleanup_class','not_before'])||!text(value.opaque_ref)) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_AUTHORIZATION');
 if(value.cleanup_class==='EXISTING_OBJECT'&&value.not_before===null) return {opaque_ref:value.opaque_ref,cleanup_class:value.cleanup_class,not_before:null};
 if(value.cleanup_class==='PENDING_UPLOAD'&&timestamp(value.not_before)) return {opaque_ref:value.opaque_ref,cleanup_class:value.cleanup_class,not_before:value.not_before};
 throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_AUTHORIZATION');
}

export function requirePendingBackend(backend:AuthorityDependency):PendingUploadCleanupBackend {
 const candidate=backend as Partial<PendingUploadCleanupBackend>;
 if(typeof candidate.closeWriters!=='function'||typeof candidate.verifyWritersClosed!=='function'||typeof candidate.removePending!=='function'||typeof candidate.verifyCompleteAbsence!=='function') {
  throw new PendingCleanupFailure('UNAVAILABLE','PENDING_CLEANUP_UNAVAILABLE');
 }
 return candidate as PendingUploadCleanupBackend;
}

export function validateWriterClosure(value:unknown,job:PendingCleanupJob,nonce:string):WriterClosureEvidence {
 if(!record(value)||!exact(value,['id','opaque_ref','generation','nonce','closed_at','contract','proof'])||
  value.id!==job.id||value.opaque_ref!==job.opaque_ref||value.nonce!==nonce||value.contract!=='WRITERS_CLOSED'||
  !text(value.generation)||!timestamp(value.closed_at)||!text(value.proof)) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_WRITER_CLOSURE');
 return value as WriterClosureEvidence;
}

export function validateCompleteAbsence(value:unknown,job:PendingCleanupJob,nonce:string,closure:WriterClosureEvidence):CompleteAbsenceEvidence {
 if(!record(value)||!exact(value,['id','kind','opaque_ref','generation','nonce','deleted','observed_at','contract','proof'])||
  value.id!==job.id||value.kind!==job.kind||value.opaque_ref!==job.opaque_ref||value.generation!==closure.generation||value.nonce!==nonce||
  value.deleted!==true||value.contract!=='COMPLETE_ABSENCE'||!timestamp(value.observed_at)||!text(value.proof)) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_COMPLETE_ABSENCE');
 let observed:bigint,closed:bigint;
 try {observed=timestampMicros(value.observed_at);closed=timestampMicros(closure.closed_at);} catch {throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_COMPLETE_ABSENCE');}
 if(observed<closed) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_COMPLETE_ABSENCE');
 return value as CompleteAbsenceEvidence;
}
