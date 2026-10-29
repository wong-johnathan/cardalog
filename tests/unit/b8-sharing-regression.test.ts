import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { GameSchema } from "../../src/contracts/common";
import { decklist } from "../../src/server/exports/format";
import { publicContacts } from "../../src/server/sharing/projection";

const row = { variant_id: "safe", game: "MTG" as const, name: "English name", set_code: "SET", collector_number: "01", finish: "NORMAL", language: "en", condition: "NM" as const, quantity: "2" };

test.each(GameSchema.options)("SIMPLE %s preserves selected game and documents every omitted item/field", game => {
  const otherGame = GameSchema.options.find(value => value !== game)!;
  const enriched = { ...row, game, unit_cost_cents: "SECRET_COST", contacts: "SECRET_CONTACT" };
  const result = decklist([
    enriched,
    { ...row, game: otherGame, variant_id: "other" },
    { ...row, game, variant_id: "multiline", name: "name\r\ninjection" },
    { ...row, game, variant_id: "blank", name: " " },
  ], game);
  expect(result).toEqual({
    text: "2 English name\n",
    omissions: [
      { variant_id: "other", reason: "OTHER_GAME" },
      { variant_id: "multiline", reason: "UNREPRESENTABLE_NAME" },
      { variant_id: "blank", reason: "UNREPRESENTABLE_NAME" },
    ],
    omitted_fields: ["printing", "finish", "language", "condition"],
  });
  expect(JSON.stringify(result)).not.toMatch(/SECRET|unit_cost|contacts|lot_id|history|finance|evidence/);
});

test.each([undefined, null, {}, { email: false, phone: false }, { email: "true", phone: 1 }])("contact visibility %j is off unless each key is literal true", visibility => {
  expect(publicContacts({ email: "PRIVATE_EMAIL", phone: "PRIVATE_PHONE" }, visibility)).toEqual({});
});

test("contacts never inherit consent or expose unsupported/nested values", () => {
  expect(publicContacts({ email: "PRIVATE", phone: "PRIVATE" }, Object.create({ email: true, phone: true }))).toEqual({});
  expect(publicContacts({ email: { value: "PRIVATE" }, phone: "PUBLIC", finance: "PRIVATE" }, { email: true, phone: true, finance: true })).toEqual({ phone: "PUBLIC" });
});
