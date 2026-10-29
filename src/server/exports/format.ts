import "server-only";
import type { Game } from "../../contracts/common";
import type { SharedHolding } from "../../contracts/lifecycle";

// RFC4180 quoting is not formula safety. Prefix before quoting if a spreadsheet
// could interpret a control/whitespace-prefixed formula. Always quote strings.
export function csvCell(value: string): string {
  const safe = /^[\u0000-\u0020]*[=+@-]/u.test(value) || /^[\t\r\n]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
const columns = ["variant_id", "game", "name", "set_code", "collector_number", "finish", "language", "condition", "quantity"] as const;
export function inventoryCsv(rows: readonly SharedHolding[]): string {
  return `${columns.join(",")}\r\n${rows.map(row => columns.map(key => csvCell(row[key])).join(",")).join("\r\n")}${rows.length ? "\r\n" : ""}`;
}
export type DecklistOmission = { variant_id: string; reason: "OTHER_GAME" | "UNREPRESENTABLE_NAME" };
// SIMPLE is quantity + English card name plain text, NOT a claim of a vendor's
// tournament/import format. Variant detail intentionally belongs in the CSV.
export function decklist(rows: readonly SharedHolding[], game: Game): { text: string; omissions: DecklistOmission[]; omitted_fields: readonly string[] } {
  const lines: string[] = [];
  const omissions: DecklistOmission[] = [];
  for (const row of rows) {
    if (row.game !== game) omissions.push({ variant_id: row.variant_id, reason: "OTHER_GAME" });
    else if (!row.name.trim() || /[\u0000-\u001f\u007f]/u.test(row.name)) omissions.push({ variant_id: row.variant_id, reason: "UNREPRESENTABLE_NAME" });
    else lines.push(`${row.quantity} ${row.name}`);
  }
  return { text: lines.join("\n") + (lines.length ? "\n" : ""), omissions, omitted_fields: ["printing", "finish", "language", "condition"] };
}
