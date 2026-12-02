import type { GameDefinition } from "./types";

export const lorcana = {
  code: "LORCANA",
  slug: "lorcana",
  label: "Lorcana",
  status: "active",
  facets: ["ink", "inkable"],
  providers: [
    {
      id: "lorcana-json",
      label: "LorcanaJSON",
      documentation: "https://lorcanajson.org/",
      data: ["catalogue", "images"],
      clearance: "UNVERIFIED",
    },
  ],
} as const satisfies GameDefinition;
