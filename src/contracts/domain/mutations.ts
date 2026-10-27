import { z } from "zod";
import { IdSchema, VersionSchema } from "../common";

// Safe persisted pointer only, never an embedded seller financial projection.
export const AcceptedEffectSchema = z.strictObject({
  resource_kind: z.string().min(1).max(80), resource_id: IdSchema,
  result_version: VersionSchema, outcome: z.string().min(1).max(80),
});
export type AcceptedEffect = Readonly<z.infer<typeof AcceptedEffectSchema>>;
