import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import {
  ModerationActionRequestSchema, ModerationActionSchema, ReportDetailSchema, ReportRequestSchema, ReportSchema, ReportTargetSchema,
  type ModerationAction, type ModerationActionRequest, type Report, type ReportDetail, type ReportRequest, type ReportTarget,
} from "../../contracts/social";

export type ModerationActor = Readonly<{ user_id: string; session_id: string; operator: boolean }>;

const REPORT_COMMANDS = { create: "ReportCreate.v1" } as const;
const MODERATION_COMMANDS = { act: "ModerationAct.v1" } as const;

// Report-scoped moderation. An operator may act on a reported object only;
// never browse a user's private threads, finance or unrelated listings. Reports
// are created by any authenticated user; the queue is operator-only.
export class ModerationService {
  constructor(private readonly db: PrismaClient, private readonly actor: ModerationActor) {}

  async createReport(raw: ReportRequest) {
    const input = ReportRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: REPORT_COMMANDS.create, schema: ReportRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        await this.assertTarget(tx, input.target_kind, input.target_id);
        return { kind: "REPORT", reporter: this.actor.user_id, variant: null, listing_ids: [], reservation_ids: [], lot_ids: [] };
      },
      authorize: async (tx) => { void tx; },
      validateNew: async (tx) => { void tx; },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "Report"(id, reporter_id, target_kind, target_id, reason, status) VALUES ($1::uuid, $2::uuid, $3::text, $4::uuid, $5::text, \'OPEN\')',
          id, this.actor.user_id, input.target_kind, input.target_id, input.reason);
        return { resource_kind: "Report", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => this.projectReport(tx, accepted.resource_id),
    }, input.idempotency_key, input);
  }

  async act(raw: ModerationActionRequest) {
    const input = ModerationActionRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: MODERATION_COMMANDS.act, schema: ModerationActionRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        if (!this.actor.operator) throw new Error("FORBIDDEN");
        const rows = await tx.$queryRawUnsafe<{ target_kind: string; target_id: string; status: string }[]>(
          'SELECT target_kind, target_id, status FROM "Report" WHERE id = $1::uuid', input.report_id);
        const r = rows[0];
        if (!r) throw new Error("NOT_FOUND");
        // Resolved reports are visible here only for this principal's delivery
        // recovery. Kernel and SQL admission still bind command/key/hash.
        if (r.status !== "OPEN") {
          const receipt = await tx.$queryRawUnsafe<{ id: string }[]>(
            'SELECT m.id FROM "MutationReceipt" m JOIN "MutationPrincipal" p ON p.id=m.principal_id WHERE p.user_id=$1::uuid AND p.kind=\'USER\' AND m.command=$2 AND m.client_key=$3',
            this.actor.user_id, MODERATION_COMMANDS.act, input.idempotency_key);
          if (!receipt.length) throw new Error("NOT_FOUND");
        }
        return { kind: "MODERATION", operator: this.actor.user_id, report_id: input.report_id, variant: null, listing_ids: [], reservation_ids: [], lot_ids: [] };
      },
      authorize: async (tx) => { void tx; },
      validateNew: async (tx) => {
        // New-action checks follow canonical receipt conflict detection. A
        // changed action under an accepted key is a conflict, not a new action.
        const rows = await tx.$queryRawUnsafe<{ target_kind: string }[]>(
          'SELECT target_kind FROM "Report" WHERE id=$1::uuid AND status=\'OPEN\'', input.report_id);
        const r = rows[0];
        if (!r) throw new Error("NOT_FOUND");
        if ((input.action === "HIDE_LISTING" && r.target_kind !== "LISTING") || (input.action === "DISABLE_USER" && r.target_kind !== "USER")) throw new Error("FORBIDDEN");
      },
      mutate: async (tx, id) => {
        const rows = await tx.$queryRawUnsafe<{ target_kind: string; target_id: string }[]>(
          'SELECT target_kind, target_id FROM "Report" WHERE id = $1::uuid', input.report_id);
        const r = rows[0]!;
        await tx.$executeRawUnsafe(
          'INSERT INTO "ModerationAction"(id, report_id, operator_id, action, effect, reason) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text)',
          id, input.report_id, this.actor.user_id, input.action, input.action, input.reason);
        await tx.$executeRawUnsafe('UPDATE "Report" SET status = \'RESOLVED\' WHERE id = $1::uuid', input.report_id);
        if (input.action === "HIDE_LISTING") {
          await tx.$executeRawUnsafe(
            'UPDATE "Listing" SET quantity = 0, status = \'CLOSED\', version = version + CASE WHEN status = \'ACTIVE\' THEN 1 ELSE 0 END WHERE id = $1::uuid',
            r.target_id,
          );
        } else {
          await tx.$executeRawUnsafe('UPDATE "User" SET disabled_at = clock_timestamp() WHERE id = $1::uuid', r.target_id);
          await tx.$executeRawUnsafe('UPDATE "Session" SET revoked_at = clock_timestamp() WHERE user_id = $1::uuid AND revoked_at IS NULL', r.target_id);
        }
        return { resource_kind: "ModerationAction", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => this.projectAction(tx, accepted.resource_id),
    }, input.idempotency_key, input);
  }

  async listReports(): Promise<Report[]>;
  async listReports(reportId: string): Promise<ReportDetail>;
  async listReports(reportId?: string): Promise<Report[] | ReportDetail> {
    if (!this.actor.operator) throw new Error("FORBIDDEN");
    if (reportId) {
      const report = await this.projectReport(this.db, reportId);
      const target = await this.projectTarget(report);
      const rows = await this.db.$queryRawUnsafe<{ id: string; report_id: string; operator_id: string | null; action: string; effect: string; reason: string; created_at: Date }[]>(
        'SELECT id,report_id,operator_id,action,effect,reason,created_at FROM "ModerationAction" WHERE report_id=$1::uuid ORDER BY created_at,id', reportId);
      const actions = rows.map((a) => ModerationActionSchema.parse({ action_id: a.id, report_id: a.report_id, operator_id: a.operator_id, action: a.action, effect: a.effect, reason: a.reason, created_at: a.created_at.toISOString() }));
      return ReportDetailSchema.parse({ report, target, actions });
    }
    const rows = await this.db.$queryRawUnsafe<{ id: string; reporter_id: string | null; target_kind: string; target_id: string; reason: string; status: string }[]>(
      'SELECT id, reporter_id, target_kind, target_id, reason, status FROM "Report" ORDER BY status, id');
    return rows.map((r) => ReportSchema.parse({ report_id: r.id, reporter_id: r.reporter_id, target_kind: r.target_kind, target_id: r.target_id, reason: r.reason, status: r.status }));
  }

  private async projectTarget(report: Report): Promise<ReportTarget> {
    if (report.target_kind === "MESSAGE") {
      const [row] = await this.db.$queryRawUnsafe<{ message_id: string; conversation_id: string; listing_id: string; kind: string; body: string | null; created_at: Date }[]>(
        `SELECT m.id message_id,m.conversation_id,c.listing_id,m.kind,m.body,m.created_at FROM "Message" m
         JOIN "Conversation" c ON c.id=m.conversation_id WHERE m.id=$1::uuid`, report.target_id);
      if (!row) throw new Error("NOT_FOUND");
      return ReportTargetSchema.parse({ target_kind: "MESSAGE", ...row, created_at: row.created_at.toISOString() });
    }
    if (report.target_kind === "LISTING") {
      const [row] = await this.db.$queryRawUnsafe<{ listing_id: string; seller_id: string; variant_id: string; condition: string; quantity: number; unit_price_cents: string; status: string; photos: unknown }[]>(
        `SELECT l.id listing_id,l.seller_id,l.variant_id,l.condition,l.quantity,l.unit_price_cents::text,l.status,
         coalesce((SELECT jsonb_agg(jsonb_build_object('photo_id',p.id,'image_url','/api/photos/'||p.id::text,'position',p.position,'label',p.label) ORDER BY p.position,p.id)
          FROM "ListingPhoto" p WHERE p.listing_id=l.id AND p.finalized_at IS NOT NULL),'[]'::jsonb) photos
         FROM "Listing" l WHERE l.id=$1::uuid`, report.target_id);
      if (!row) throw new Error("NOT_FOUND");
      return ReportTargetSchema.parse({ target_kind: "LISTING", ...row });
    }
    const [row] = await this.db.$queryRawUnsafe<{ seller_id: string; display_name: string; verified: boolean; completed_review_count: number; completed_rating_sum: number; reference_count: number }[]>(
      `SELECT u.id seller_id,up.display_name,(u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM "AuthToken" t WHERE t.user_id=u.id AND t.kind='VERIFY' AND t.consumed_at IS NOT NULL)) verified,
       (SELECT count(rv.id)::int FROM "Review" rv JOIN "Reservation" r ON r.id=rv.reservation_id WHERE r.status='COMPLETED' AND ((r.seller_id=u.id AND rv.reviewer_id=r.buyer_id) OR (r.buyer_id=u.id AND rv.reviewer_id=r.seller_id))) completed_review_count,
       (SELECT coalesce(sum(rv.rating),0)::int FROM "Review" rv JOIN "Reservation" r ON r.id=rv.reservation_id WHERE r.status='COMPLETED' AND ((r.seller_id=u.id AND rv.reviewer_id=r.buyer_id) OR (r.buyer_id=u.id AND rv.reviewer_id=r.seller_id))) completed_rating_sum,
       (SELECT count(*)::int FROM "Reference" rf WHERE rf.subject_id=u.id) reference_count
       FROM "User" u JOIN "UserProfile" up ON up.user_id=u.id WHERE u.id=$1::uuid`, report.target_id);
    if (!row) throw new Error("NOT_FOUND");
    return ReportTargetSchema.parse({ target_kind: "USER", ...row });
  }

  private async assertTarget(tx: Tx, kind: string, id: string) {
    const rows = kind === "LISTING"
      ? await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "Listing" WHERE id = $1::uuid', id)
      : kind === "USER"
        ? await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "User" WHERE id = $1::uuid', id)
        : await tx.$queryRawUnsafe<{ id: string }[]>(
          'SELECT m.id FROM "Message" m JOIN "Conversation" c ON c.id = m.conversation_id WHERE m.id = $1::uuid AND (c.buyer_id = $2::uuid OR c.seller_id = $2::uuid)',
          id, this.actor.user_id);
    if (!rows[0]) throw new Error("NOT_FOUND");
  }

  private async projectReport(tx: Tx, id: string): Promise<Report> {
    const rows = await tx.$queryRawUnsafe<{ id: string; reporter_id: string | null; target_kind: string; target_id: string; reason: string; status: string }[]>(
      'SELECT id, reporter_id, target_kind, target_id, reason, status FROM "Report" WHERE id = $1::uuid', id);
    const r = rows[0];
    if (!r) throw new Error("NOT_FOUND");
    return ReportSchema.parse({ report_id: r.id, reporter_id: r.reporter_id, target_kind: r.target_kind, target_id: r.target_id, reason: r.reason, status: r.status });
  }

  private async projectAction(tx: Tx, id: string): Promise<ModerationAction> {
    const rows = await tx.$queryRawUnsafe<{ id: string; report_id: string; operator_id: string | null; action: string; effect: string; reason: string; created_at: Date }[]>(
      'SELECT id, report_id, operator_id, action, effect, reason, created_at FROM "ModerationAction" WHERE id = $1::uuid', id);
    const a = rows[0]!;
    return ModerationActionSchema.parse({ action_id: a.id, report_id: a.report_id, operator_id: a.operator_id, action: a.action, effect: a.effect, reason: a.reason, created_at: a.created_at.toISOString() });
  }
}
