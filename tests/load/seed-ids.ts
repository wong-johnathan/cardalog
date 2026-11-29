import { createHash } from "node:crypto";

// Synthetic fixture identities only, never normalization of supplied DTO IDs.
export function fixtureUuid(label: string) {
  const digest = createHash("md5").update(label).digest("hex");
  // Fix version and RFC variant bits; retain 122 deterministic digest bits.
  const hex = `${digest.slice(0, 12)}4${digest.slice(13, 16)}8${digest.slice(17)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// SQL expressions are owned literal fixture code, never user input.
export function fixtureUuidSql(expression: string) {
  return `overlay(overlay(md5(${expression}) placing '4' from 13 for 1) placing '8' from 17 for 1)::uuid`;
}
