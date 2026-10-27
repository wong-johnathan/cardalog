import type { CatalogueRecord } from "../../src/contracts/catalogue";
import type { Game } from "../../src/contracts/common";
// Authored synthetic corpus, NOT captured provider responses, licensed art,
// real named cards, exhaustive supported sets, or production coverage evidence.
export const fixtureRevision = "synthetic-catalogue-v1";
const games: Game[] = ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"];
const attributes = [
  { color: "BLUE", mana_value: 2 }, { element: "WATER", stage: "BASIC" }, { element: "WATER", level: 1 },
  { domain: "MIND", energy: 2 }, { ink: "SAPPHIRE", inkable: true },
];
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const catalogueFixtures: readonly CatalogueRecord[] = games.flatMap((game, index) =>
  Array.from({ length: 4 }, (_, i): CatalogueRecord => ({
    id: uuid(1000 + index * 10 + i), card_id: uuid(2000 + index), printing_id: uuid(3000 + index * 10 + Math.floor(i / 2)),
    game, name: `Demo ${game} Scholar`, set_code: `DEMO-${game}`, collector_number: String(Math.floor(i / 2) + 1),
    language: i === 3 ? "ja" : "en", finish: i % 2 ? "FOIL" : "NORMAL", is_promo: i >= 2,
    release_date: "2026-01-01", source: "SYNTHETIC:v1", source_id: `${game}:opaque/00${i}:alpha`,
    attributes: { rarity: "RARE", type: "UNIT", ...attributes[index] },
    faces: index === 0 ? [{ name: "Demo Front", text: "Authored front-face fixture." }, { name: "Demo Back", text: "Authored back-face fixture." }] : [{ name: `Demo ${game} Scholar`, text: "Authored gameplay fixture, not real rules text." }],
  })),
);
