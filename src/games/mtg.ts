import type { GameDefinition } from "./types";

export const mtg = {
  code: "MTG",
  slug: "mtg",
  label: "Magic: The Gathering",
  status: "active",
  facets: ["color", "mana_value"],
  providers: [
    {
      id: "scryfall",
      label: "Scryfall API",
      documentation: "https://scryfall.com/docs/api",
      data: ["catalogue", "images", "prices"],
      clearance: "UNVERIFIED",
    },
  ],
} as const satisfies GameDefinition;
