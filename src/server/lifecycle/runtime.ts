import 'server-only';
import { createDatabasePool } from '../db';
import { readSessionToken } from '../auth/cookie';
import { hashOpaqueToken } from '../auth/token';
import { handleDeletionRequest } from './http';
import { requireDeadlineAuthority } from './key-deadline';
import type pg from 'pg';
let pool:pg.Pool|undefined;
function getPool() {
 if(pool) return pool;
 const url=process.env.DATABASE_URL;if(!url) throw new Error('DELETION_RUNTIME_REQUIRED');
 pool=createDatabasePool(url);return pool;
}
// This is an actual production readiness seam, not a launch PASS. Retention
// must integrate authenticated external authority/journal/envelope evidence;
// there is intentionally no env flag or test-double launch override here.
export async function requireDeletionLaunchReady():Promise<void> {await requireDeadlineAuthority();}
export function deletionRoute(request:Request) {
 return handleDeletionRequest(request,{resolve:async req=>{
  const token=readSessionToken(req.headers.get('cookie'));if(!token) return null;
  const db=getPool();const {rows}=await db.query<{user_id:string;session_id:string}>('SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL',[hashOpaqueToken(token)]);
  const actor=rows[0];return actor?{async requestDeletion(){await db.query('SELECT request_deletion_v1($1::uuid,$2::uuid)',[actor.user_id,actor.session_id]);}}:null;
 }});
}
