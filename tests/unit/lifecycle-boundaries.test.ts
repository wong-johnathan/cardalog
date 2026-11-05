import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { csvCell, inventoryCsv, decklist } from "../../src/server/exports/format";
import { publicContacts } from "../../src/server/sharing/projection";
import { addSixUtcCalendarMonths } from "../../src/server/lifecycle/calendar";
import { unavailableSubjectKeyDeadlineBackend, requireDeadlineAuthority } from "../../src/server/lifecycle/key-deadline";

const row = { variant_id: "a", game: "MTG" as const, name: '=HYPERLINK("evil")', set_code: "SET", collector_number: "01", finish: "NORMAL", language: "en", condition: "NM" as const, quantity: "2" };

test.each(["=SUM(1)", "+cmd", "-cmd", "@cmd", "\t=cmd", "\r=cmd", " \n+cmd", "\u0000=cmd"])("CSV neutralizes spreadsheet prefix %j", value => {
  expect(csvCell(value).startsWith('"\'')).toBe(true);
});
test("CSV quotes delimiter/CR/LF/quotes and selects only allowed columns", () => {
  const enriched = { ...row, name: 'a,"b"\nc', unit_cost_cents: "SECRET" };
  const output = inventoryCsv([enriched]);
  expect(output).toContain('"a,""b""\nc"');
  expect(output).not.toMatch(/SECRET|cost|proceeds|valuation|lot_id|contacts/);
});
test("independent CSV parser round-trips IDs, attributes, quantities and quoted CR/LF", () => {
  const original = { ...row, name: 'name,"quoted"\r\nnext', collector_number: "01,2" };
  const parsed = parseCsv(inventoryCsv([original, { ...original, name: "=formula" }]));
  expect(parsed[0]).toEqual(["variant_id", "game", "name", "set_code", "collector_number", "finish", "language", "condition", "quantity"]);
  expect(parsed[1]).toEqual(["a", "MTG", original.name, "SET", "01,2", "NORMAL", "en", "NM", "2"]);
  expect(parsed[2]?.[2]).toBe("'=formula");
});
test("per-game simple decklist reports other games and unrepresentable names instead of dropping silently", () => {
  const result = decklist([row, { ...row, variant_id: "b", game: "POKEMON" }, { ...row, variant_id: "c", name: "two\nlines" }], "MTG");
  expect(result.text).toContain('2 =HYPERLINK("evil")');
  expect(result.omissions).toEqual([{ variant_id: "b", reason: "OTHER_GAME" }, { variant_id: "c", reason: "UNREPRESENTABLE_NAME" }]);
});
test("contacts require individual literal true opt-in and fixed allow-list", () => {
  expect(publicContacts({ email: "private", phone: "private", cost: "SECRET" }, {})).toEqual({});
  expect(publicContacts({ email: "public", phone: "private", cost: "SECRET" }, { email: true, phone: "true", cost: true })).toEqual({ email: "public" });
});
test.each([
  ["2023-08-31T12:34:56.789Z", "2024-02-29T12:34:56.789Z"],
  ["2024-08-31T12:34:56.789Z", "2025-02-28T12:34:56.789Z"],
  ["2024-02-29T00:00:00.000Z", "2024-08-29T00:00:00.000Z"],
  ["2024-12-31T23:59:59.999Z", "2025-06-30T23:59:59.999Z"],
])("six calendar months %s", (source, target) => expect(addSixUtcCalendarMonths(new Date(source)).toISOString()).toBe(target));
test("default key backend fails closed, and a test double cannot establish launch readiness", async () => {
  expect(unavailableSubjectKeyDeadlineBackend.evidence).toBe("UNAVAILABLE");
  await expect(unavailableSubjectKeyDeadlineBackend.schedule({ subject_id: "a", purge_at: "2027-01-01T00:00:00.000Z", idempotency_key: "a" })).rejects.toThrow("SUBJECT_KEY_DEADLINE_UNAVAILABLE");
  await expect(requireDeadlineAuthority(unavailableSubjectKeyDeadlineBackend)).rejects.toThrow("SUBJECT_KEY_DEADLINE_UNAVAILABLE");
  await expect(requireDeadlineAuthority({ ...unavailableSubjectKeyDeadlineBackend, evidence: "NON_SECURITY_TEST_DOUBLE" })).rejects.toThrow("SUBJECT_KEY_DEADLINE_UNAVAILABLE");
});

// Independent state-machine parser, not the serializer's escaping logic.
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { field += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && char === ",") { row.push(field); field = ""; }
    else if (!quoted && char === "\r" && text[index + 1] === "\n") {
      row.push(field); rows.push(row); row = []; field = ""; index++;
    } else field += char;
  }
  if (quoted || field || row.length) throw new Error("Invalid test CSV");
  return rows;
}
