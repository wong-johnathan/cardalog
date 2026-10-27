// Bulk reference-adjusted asking price (DATA_DESIGN §money, UI_SPEC C15):
//   reference cents -> adjustment (basis points) -> price floor -> round-half-up.
// Deterministic integer arithmetic, identical server and preview; no floats/FX.
//   adjusted = reference * (10000 + bps)          (units: cent * 10000)
//   floored  = max(adjusted, floor_cents * 10000) (price floor, a minimum)
//   result   = round-half-up to whole cents.
export function referenceAdjustedPrice(reference_cents: string, adjustment_bps: number, floor_cents: string): string {
  const ref = BigInt(reference_cents);
  const bps = BigInt(adjustment_bps);
  const floor = BigInt(floor_cents);
  const adjusted = ref * (10000n + bps);
  const floored = adjusted > floor * 10000n ? adjusted : floor * 10000n;
  // Half-up for nonnegative values: add half a cent then truncate.
  const rounded = (floored + 5000n) / 10000n;
  if (rounded < 0n) throw new Error("VALIDATION");
  return rounded.toString();
}

// Sniff a JPEG/PNG/WebP from magic bytes (not filename extension). Returns the
// canonical MIME type, or null when the content is not a supported image.
export function sniffImageMime(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}
