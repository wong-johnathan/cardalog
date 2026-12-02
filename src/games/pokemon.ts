import type { GameDefinition } from "./types";

export const pokemon = {
  code: "POKEMON",
  slug: "pokemon",
  label: "Pokemon",
  status: "active",
  facets: ["element", "stage"],
  providers: [
    {
      id: "tcgdex",
      label: "TCGdex",
      documentation: "https://tcgdex.dev/",
      data: ["catalogue", "images", "prices"],
      clearance: "UNVERIFIED",
    },
    {
      id: "scrydex-pokemon",
      label: "Scrydex Pokémon API",
      documentation: "https://scrydex.com/docs/pokemon/api-reference",
      data: ["catalogue", "images", "prices"],
      clearance: "UNVERIFIED",
    },
  ],
} as const satisfies GameDefinition;
