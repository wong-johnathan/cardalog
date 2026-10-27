// Owner-private financial display helpers. These only format already-delivered
// server-authoritative cents strings; they never calculate or fabricate money,
// FX, valuation or profit. Pure and safe to run on the client.

export const CONDITION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  NM: "Near Mint",
  LP: "Lightly Played",
  MP: "Moderately Played",
  HP: "Heavily Played",
  DAMAGED: "Damaged",
});

// Monetary transport is a string of base-10 cents to avoid bigint JSON loss.
// Rendering to two decimal places is a display concern, not an arithmetic one.
export function formatCents(amountCents: string | null | undefined): string {
  if (amountCents === null || amountCents === undefined) return "—";
  const negative = amountCents.startsWith("-");
  const digits = negative ? amountCents.slice(1) : amountCents;
  const padded = digits.padStart(3, "0");
  const whole = padded.slice(0, -2);
  const fraction = padded.slice(-2);
  return `${negative ? "-" : ""}$${whole}.${fraction}`;
}

export function costProvenanceLabel(provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"): string {
  switch (provenance) {
    case "UNKNOWN": return "Cost unknown";
    case "RECORDED_ZERO": return "Recorded $0.00";
    case "RECORDED": return "Recorded cost";
  }
}

export function costProvenanceNote(provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"): string {
  switch (provenance) {
    case "UNKNOWN": return "No purchase cost was recorded.";
    case "RECORDED_ZERO": return "Recorded explicitly at $0.00 (not missing).";
    case "RECORDED": return "Recorded acquisition cost.";
  }
}

export function freshnessLabel(freshness: "CURRENT" | "STALE"): string {
  return freshness === "STALE" ? "Stale estimate" : "Current reference";
}

export function valuationStatusLabel(status: "EMPTY" | "COMPLETE" | "PARTIAL" | "UNAVAILABLE"): string {
  switch (status) {
    case "EMPTY": return "Empty inventory";
    case "COMPLETE": return "Complete valuation";
    case "PARTIAL": return "Partial valuation";
    case "UNAVAILABLE": return "Valuation unavailable";
  }
}
