import { z } from "zod";
import { ConditionSchema, GameSchema, IdSchema } from "./common";

// Deliberately separate from the owner's inventory DTO. No lot, history,
// finance, contact, receipt, allocation or acquisition fields can be serialized.
export const SharedHoldingSchema = z.strictObject({
  variant_id: IdSchema, game: GameSchema, name: z.string(), set_code: z.string(),
  collector_number: z.string(), finish: z.string(), language: z.string(),
  condition: ConditionSchema, quantity: z.string().regex(/^[1-9][0-9]*$/),
});
export type SharedHolding = z.infer<typeof SharedHoldingSchema>;
export const SharedProfileSchema = z.strictObject({
  display_name: z.string(), contacts: z.strictObject({ email: z.string().optional(), phone: z.string().optional() }),
});
export type SharedProfile = z.infer<typeof SharedProfileSchema>;
export const ExportQuerySchema = z.strictObject({
  subject_id: IdSchema.optional(), game: GameSchema.optional(), format: z.literal("SIMPLE").optional(),
});
