import type { GameDefinition } from "./types";
import { tcgcsvProvider } from "./tcgcsv";

export const lorcana = {
  code: "LORCANA",
  slug: "lorcana",
  label: "Lorcana",
  status: "active",
  facets: ["ink", "inkable"],
  providers: [
    tcgcsvProvider,
    {
      id: "lorcana-json",
      label: "LorcanaJSON",
      documentation: "https://lorcanajson.org/",
      data: ["catalogue", "images"],
      clearance: "UNVERIFIED",
    },
  ],
} as const satisfies GameDefinition;
