// Public catalogue/insights display helpers. These only format already-delivered
// server-authoritative cents strings; they never calculate or fabricate money,
// FX, valuation or basis-point arithmetic. Pure and safe to run on the client.

export function formatCents(amountCents: string | null | undefined): string {
  if (amountCents === null || amountCents === undefined) return "—";
  const negative = amountCents.startsWith("-");
  const digits = negative ? amountCents.slice(1) : amountCents;
  const padded = digits.padStart(3, "0");
  const whole = padded.slice(0, -2);
  const fraction = padded.slice(-2);
  return `${negative ? "-" : ""}$${whole}.${fraction}`;
}

// Signed basis points are transported as base-10 integer strings and truncate
// toward zero on the server. Display as a signed percentage to two decimals.
export function formatBasisPoints(basisPoints: string | null | undefined): string {
  if (basisPoints === null || basisPoints === undefined) return "—";
  const negative = basisPoints.startsWith("-");
  const digits = negative ? basisPoints.slice(1) : basisPoints;
  const padded = digits.padStart(3, "0");
  const whole = padded.slice(0, -2);
  const fraction = padded.slice(-2);
  return `${negative ? "-" : "+"}${whole}.${fraction}%`;
}

export function formatAsOf(instant: string | null | undefined): string {
  if (!instant) return "—";
  // UTC instants arrive as ISO-8601; render a stable, unambiguous UTC label.
  return `${instant} UTC`;
}

export const FINISH_LABELS: Readonly<Record<string, string>> = Object.freeze({
  NORMAL: "Normal",
  FOIL: "Foil",
  HOLOFOIL: "Holofoil",
  REVERSE_HOLOFOIL: "Reverse holofoil",
  COLD_FOIL: "Cold foil",
  ETCHED_FOIL: "Etched foil",
});

export { GAME_LABELS } from "../../games";


export function catalogueModeLabel(mode: string) {
  return mode === "fixture" ? "Synthetic fixture data" : mode === "live" ? "TCGCSV catalogue" : "Catalogue unavailable";
}
