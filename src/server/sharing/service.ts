import "server-only";
import type { Queryable } from "../auth/session";
import { IdSchema } from "../../contracts/common";
import { SharedHoldingSchema, SharedProfileSchema, type SharedHolding, type SharedProfile } from "../../contracts/lifecycle";
import { publicContacts } from "./projection";

// Each read is ONE statement: current consent/access gate and safe projection
// share a snapshot. Never reuse owner read models, even for logged-in owners.
const verified = `u.disabled_at IS NULL AND (u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM "AuthToken" t WHERE t.user_id=u.id AND t.kind='VERIFY' AND t.consumed_at IS NOT NULL))`;
export class SharingReader {
  constructor(private readonly db: Queryable) {}
  async profile(subjectId: string): Promise<SharedProfile> {
    const result = await this.db.query(`SELECT p.display_name,p.contacts,p.contact_visibility
      FROM "User" u JOIN "ShareSetting" s ON s.user_id=u.id JOIN "UserProfile" p ON p.user_id=u.id
      WHERE u.id=$1::uuid AND s.profile_public AND ${verified}`, [IdSchema.parse(subjectId)]);
    const row = result.rows[0];
    if (!row) throw new Error("NOT_FOUND");
    return SharedProfileSchema.parse({ display_name: row.display_name, contacts: publicContacts(row.contacts, row.contact_visibility) });
  }
  async inventory(subjectId: string): Promise<SharedHolding[]> {
    return readHoldings(this.db, { subject_id: IdSchema.parse(subjectId) });
  }
}
export type HoldingAccess = { subject_id: string } | { user_id: string; session_id: string };
export async function readHoldings(db: Queryable, access: HoldingAccess): Promise<SharedHolding[]> {
  const shared = "subject_id" in access;
  const id = shared ? access.subject_id : access.user_id;
  const result = await db.query(`WITH permitted AS (
      SELECT u.id FROM "User" u WHERE u.id=$1::uuid AND ${shared
        ? `${verified} AND EXISTS(SELECT 1 FROM "ShareSetting" s WHERE s.user_id=u.id AND s.inventory_public)`
        : `u.disabled_at IS NULL AND EXISTS(SELECT 1 FROM "Session" s WHERE s.id=$2::uuid AND s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`}
    ), holdings AS (
      SELECT l.variant_id,c.game_code game,c.name,p.set_code,p.collector_number,v.finish,v.language,l.condition,sum(l.quantity)::text quantity
      FROM permitted a JOIN "Lot" l ON l.user_id=a.id JOIN "Variant" v ON v.id=l.variant_id
      JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id
      WHERE l.quantity>0 GROUP BY l.variant_id,c.game_code,c.name,p.set_code,p.collector_number,v.finish,v.language,l.condition
    ) SELECT EXISTS(SELECT 1 FROM permitted) allowed,
      coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.game,h.name,h.variant_id,h.condition) FROM holdings h),'[]'::jsonb) holdings`,
    shared ? [id] : [id, access.session_id]);
  if (result.rows[0]?.allowed !== true) throw new Error(shared ? "NOT_FOUND" : "FORBIDDEN");
  return SharedHoldingSchema.array().parse(result.rows[0].holdings);
}
