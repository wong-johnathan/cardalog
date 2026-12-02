import { z } from "zod";
import type { Money } from "./common";

export const OwnerCompletionOptionsSchema = z.strictObject({
  mode: z.enum(["PRINTINGS", "ALL_FINISHES"]).default("PRINTINGS"),
  include_promos: z.boolean().default(false),
});
export type OwnerCompletionOptions = z.infer<typeof OwnerCompletionOptionsSchema>;
export type OwnerCompletion = Readonly<{
  identity: string;
  denominator: number | null;
  owned_eligible_variants: number | null;
  owned_targets: number | null;
  missing_count: number | null;
  missing_estimate: Money | null;
  known_missing_subtotal: Money | null;
  missing_price_targets: number | null;
  reason: "CATALOGUE_UNAVAILABLE" | null;
  estimate_reason: "CATALOGUE_UNAVAILABLE" | "MISSING_CURRENT_REFERENCE" | null;
  scope: OwnerCompletionOptions & {
    language: "en";
    ownership: "SESSION_OWNER_REMAINING_COPIES";
    estimate_policy: "LOWEST_ELIGIBLE_CURRENT_REFERENCE_PER_MISSING_TARGET";
    reference_source: "SYNTHETIC:v1" | "TCGCSV";
    reference_scope: "FINISH";
    reference_policy: "USD_SNAPSHOT_CURRENT_WITHIN_24H" | "USD_MARKET_CURRENT_WITHIN_24H";
    realizable_sale_value: false;
  };
  mode: "fixture" | "live" | "unavailable";
  notice: string;
  production_coverage: "UNMEASURED";
}>;
