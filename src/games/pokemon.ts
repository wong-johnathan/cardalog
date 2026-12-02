import type { GameDefinition } from "./types";
import { tcgcsvProvider } from "./tcgcsv";

export const pokemon = {
  code: "POKEMON",
  slug: "pokemon",
  label: "Pokemon",
  status: "active",
  facets: ["element", "stage"],
  providers: [
    tcgcsvProvider,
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
