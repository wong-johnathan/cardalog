import type { GameDefinition } from "./types";

// Preserve persisted catalogue identities, fixture tests, and old URLs without
// offering this game as a workspace in the four-game deployment.
export const legacyGa = {
  code: "GA",
  slug: "grand-archive",
  label: "Grand Archive",
  status: "legacy",
  facets: ["element", "level"],
  providers: [],
} as const satisfies GameDefinition;
