import type { ProviderCandidate } from "./types";

// Discovery information only. Deployment-specific clearance is stored in the
// admin-owned ProviderApproval database record, not in browser metadata.
export const tcgcsvProvider = {
  id: "tcgcsv",
  label: "TCGCSV market products and prices",
  documentation: "https://tcgcsv.com/docs",
  data: ["catalogue", "prices"],
  clearance: "UNVERIFIED",
} as const satisfies ProviderCandidate;
