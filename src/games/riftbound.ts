import type { GameDefinition } from "./types";
import { tcgcsvProvider } from "./tcgcsv";

export const riftbound = {
  code: "RIFTBOUND",
  slug: "riftbound",
  label: "Riftbound",
  status: "active",
  facets: ["domain", "energy"],
  providers: [
    tcgcsvProvider,
    {
      id: "riot-riftbound-content-v1",
      label: "Riot Riftbound content API",
      documentation: "https://developer.riotgames.com/docs/riftbound",
      data: ["catalogue", "images"],
      clearance: "UNVERIFIED",
    },
  ],
} as const satisfies GameDefinition;
