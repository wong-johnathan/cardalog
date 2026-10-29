import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan } from "../transactions/locks";
import {
  ReferenceRequestSchema, ReferenceSchema, ReviewRequestSchema, ReviewSchema,
  type ReferenceRequest, type ReviewRequest,
} from "../../contracts/social";

export type TrustActor = Readonly<{ user_id: string; session_id: string }>;

const TRUST_COMMANDS = { review: "ReviewCreate.v1", reference: "ReferenceCreate.v1" } as const;

// Trust: one review per completed-deal participant (rating 1-5, never self) and
// freeform references about another user (never self). Participant-scoped.
export class TrustService {
  constructor(private readonly db: PrismaClient, private readonly actor: TrustActor) {}

  async createReview(raw: ReviewRequest) {
    const input = ReviewRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: TRUST_COMMANDS.review, schema: ReviewRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const rows = await tx.$queryRawUnsafe<{ seller_id: string; buyer_id: string; variant_id: string; status: string }[]>(
          'SELECT seller_id, buyer_id, variant_id, status FROM "Reservation" WHERE id = $1::uuid', input.reservation_id);
        const r = rows[0];
        if (!r || r.status !== "COMPLETED") throw new Error("FORBIDDEN");
        if (this.actor.user_id !== r.seller_id && this.actor.user_id !== r.buyer_id) throw new Error("FORBIDDEN");
        const other = this.actor.user_id === r.seller_id ? r.buyer_id : r.seller_id;
        return { kind: "TRUST", reviewer: this.actor.user_id, other, variant: r.variant_id, target: input.reservation_id, listing_ids: [], reservation_ids: [input.reservation_id], lot_ids: [] };
      },
      authorize: async (tx) => { void tx; },
      validateNew: async (tx) => {
        // Business identity is (reservation, reviewer), independent of the
        // transport key. Entry locks the reservation and both users, so a
        // parallel new-key duplicate observes the winner as a domain conflict.
        // Same-key recovery occurs in the kernel before validateNew.
        const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
          'SELECT id FROM "Review" WHERE reservation_id=$1::uuid AND reviewer_id=$2::uuid',
          input.reservation_id, this.actor.user_id);
        if (rows.length) throw new Error("REVIEW_EXISTS");
      },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "Review"(id, reservation_id, reviewer_id, rating, body) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::int, $5::text)',
          id, input.reservation_id, this.actor.user_id, input.rating, input.body);
        return { resource_kind: "Review", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => {
        const rows = await tx.$queryRawUnsafe<{ id: string; reservation_id: string; reviewer_id: string; rating: number; body: string | null }[]>(
          'SELECT id, reservation_id, reviewer_id, rating, body FROM "Review" WHERE id = $1::uuid', accepted.resource_id);
        return ReviewSchema.parse({ review_id: rows[0]!.id, reservation_id: rows[0]!.reservation_id, reviewer_id: rows[0]!.reviewer_id, rating: rows[0]!.rating, body: rows[0]!.body });
      },
    }, input.idempotency_key, input);
  }

  async createReference(raw: ReferenceRequest) {
    const input = ReferenceRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: TRUST_COMMANDS.reference, schema: ReferenceRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
          'SELECT id FROM "User" WHERE id = $1::uuid AND disabled_at IS NULL', input.subject_id);
        if (!rows[0]) throw new Error("NOT_FOUND");
        if (input.subject_id === this.actor.user_id) throw new Error("FORBIDDEN");
        return { kind: "TRUST", reviewer: this.actor.user_id, other: input.subject_id, variant: null, target: input.subject_id, listing_ids: [], reservation_ids: [], lot_ids: [] };
      },
      authorize: async (tx) => { void tx; },
      validateNew: async (tx) => { void tx; },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "Reference"(id, author_id, subject_id, body) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text)',
          id, this.actor.user_id, input.subject_id, input.body);
        return { resource_kind: "Reference", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => {
        const rows = await tx.$queryRawUnsafe<{ id: string; author_id: string; subject_id: string; body: string | null }[]>(
          'SELECT id, author_id, subject_id, body FROM "Reference" WHERE id = $1::uuid', accepted.resource_id);
        return ReferenceSchema.parse({ reference_id: rows[0]!.id, author_id: rows[0]!.author_id, subject_id: rows[0]!.subject_id, body: rows[0]!.body });
      },
    }, input.idempotency_key, input);
  }
}
