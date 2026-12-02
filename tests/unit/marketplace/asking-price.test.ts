import { describe, expect, it } from "vitest";
import { parseAskingPrice } from "../../../src/components/marketplace/marketplace";
describe("marketplace asking-price input", () => {
  it("uses exact decimal cents", () => {
    expect(parseAskingPrice("0")).toBe("0");
    expect(parseAskingPrice("01.2")).toBe("120");
    expect(parseAskingPrice("9999999.99")).toBe("999999999");
    expect(parseAskingPrice("10000000")).toBe("1000000000");
  });
  it("rejects absent, invalid, over-precise and excessive prices", () => {
    for (const value of ["", "-1", "1e5", "1.234", "10000000.01", "USD 1","1,000.50"]) expect(parseAskingPrice(value)).toBeNull();
  });
});
