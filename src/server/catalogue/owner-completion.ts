import "server-only";
import { z, ZodError } from "zod";
import type { PrismaClient } from "../generated/prisma/client";
import { GameSchema } from "../../contracts/common";
import { OwnerCompletionOptionsSchema, type OwnerCompletion, type OwnerCompletionOptions } from "../../contracts/owner-completion";
import type { InventoryActor } from "../inventory/service";
import { CatalogueReader, catalogueStatus } from "./service";

function validateIdentity(identity: string) {
  const [game, ...code] = identity.split(":");
  const parsedGame = GameSchema.parse(game);
  z.string().min(1).max(100).parse(code.join(":"));
  return parsedGame;
}

// No owner selector in this read contract. The actor is resolved from the opaque
// cookie, then revalidated within the same repeatable-read ownership snapshot.
export class OwnerCompletionReader {
  constructor(private readonly db: PrismaClient, private readonly actor: InventoryActor, private readonly fixtureMode = false) {}
  async read(identity: string, rawOptions: OwnerCompletionOptions = { mode: "PRINTINGS", include_promos: false }): Promise<OwnerCompletion> {
    const game = validateIdentity(identity);
    const options = OwnerCompletionOptionsSchema.parse(rawOptions);
    const scope: OwnerCompletion["scope"] = { ...options, language: "en", ownership: "SESSION_OWNER_REMAINING_COPIES",
      estimate_policy: "LOWEST_ELIGIBLE_CURRENT_REFERENCE_PER_MISSING_TARGET", reference_source: this.fixtureMode ? "SYNTHETIC:v1" : "TCGCSV", reference_scope: "FINISH",
      reference_policy: this.fixtureMode ? "USD_SNAPSHOT_CURRENT_WITHIN_24H" : "USD_MARKET_CURRENT_WITHIN_24H", realizable_sale_value: false };
    return this.db.$transaction(async tx => {
      const active = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT s.id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', this.actor.session_id, this.actor.user_id);
      if (!active.length) throw new Error("FORBIDDEN");
      const reader = new CatalogueReader(tx, this.fixtureMode);
      const mode = await reader.modeForGame(game);
      if (mode === "unavailable") return { identity, denominator: null, owned_eligible_variants: null, owned_targets: null, missing_count: null,
        missing_estimate: null, known_missing_subtotal: null, missing_price_targets: null, reason: "CATALOGUE_UNAVAILABLE", estimate_reason: "CATALOGUE_UNAVAILABLE",
        scope, ...catalogueStatus(mode) };
      // Presence only: remaining listed/reserved copies are still owned. Never
      // select costs, lot ids/history, listing/deal state or contact fields.
      const owned = await tx.$queryRawUnsafe<{ variant_id: string }[]>('SELECT DISTINCT l.variant_id FROM "Lot" l JOIN "Variant" v ON v.id=l.variant_id JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id WHERE l.user_id=$1::uuid AND l.quantity>0 AND c.game_code=$2 AND p.set_code=$3', this.actor.user_id, identity.split(":")[0], identity.slice(identity.indexOf(":") + 1));
      const { model, owned_eligible_variants } = await reader.completion(identity, options, Object.fromEntries(owned.map(r => [r.variant_id, 1])));
      return { identity, denominator: model.denominator, owned_eligible_variants, owned_targets: model.owned_targets, missing_count: model.missing.length,
        missing_estimate: model.missing_price_targets ? null : model.known_missing_subtotal, known_missing_subtotal: model.known_missing_subtotal,
        missing_price_targets: model.missing_price_targets, reason: null, estimate_reason: model.missing_price_targets ? "MISSING_CURRENT_REFERENCE" : null,
        scope, ...catalogueStatus(mode) };
    }, { isolationLevel: "RepeatableRead" });
  }
}

const response = (status: number, body: unknown) => Response.json(body, { status, headers: {
  "Cache-Control": "private, no-store", Vary: "Cookie", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff",
} });
export async function handleOwnerCompletionRequest(request: Request, resolve: (request: Request) => Promise<OwnerCompletionReader | null>): Promise<Response> {
  const fail = (status: number, code: string) => response(status, { ok: false, error: { code } });
  try {
    if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
    const reader = await resolve(request);
    if (!reader) return fail(401, "UNAUTHENTICATED");
    const url = new URL(request.url);
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length) return fail(422, "VALIDATION");
    const query = z.strictObject({ mode: z.enum(["PRINTINGS", "ALL_FINISHES"]).default("PRINTINGS"), include_promos: z.enum(["true", "false"]).default("false") }).parse(Object.fromEntries(url.searchParams));
    const identity = decodeURIComponent(url.pathname.split("/").at(-2)!);
    return response(200, { ok: true, data: await reader.read(identity, { mode: query.mode, include_promos: query.include_promos === "true" }) });
  } catch (error) {
    if (error instanceof ZodError || error instanceof URIError) return fail(422, "VALIDATION");
    if (error instanceof Error && error.message === "FORBIDDEN") return fail(403, "FORBIDDEN");
    if (error instanceof Error && error.message === "NOT_FOUND") return fail(404, "NOT_FOUND");
    return fail(503, "UNAVAILABLE");
  }
}
