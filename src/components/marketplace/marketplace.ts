import { AskingPriceCentsSchema } from "../../contracts/listings";

// Use exact decimal text; avoid binary floating-point rounding or unknown price.
export function parseAskingPrice(value: string): string | null {
  const text = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const cents = (whole! + fraction.padEnd(2, "0")).replace(/^0+(?=\d)/, "");
  const checked = AskingPriceCentsSchema.safeParse(cents);
  return checked.success ? checked.data : null;
}
