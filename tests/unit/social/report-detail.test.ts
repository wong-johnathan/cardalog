import { expect, test } from "vitest";
import { ReportDetailSchema } from "../../../src/contracts/social";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("report detail allows only one selected message plus report-scoped audit", () => {
  const detail = {
    report: { report_id: id(1), reporter_id: id(2), target_kind: "MESSAGE", target_id: id(3), reason: "reported", status: "RESOLVED" },
    target: { target_kind: "MESSAGE", message_id: id(3), conversation_id: id(4), listing_id: id(5), kind: "TEXT", body: "selected", created_at: "2026-01-01T00:00:00.000Z" },
    actions: [{ action_id: id(6), report_id: id(1), operator_id: id(7), action: "HIDE_LISTING", effect: "HIDE_LISTING", reason: "reason", created_at: "2026-01-01T00:00:01.000Z" }],
  };
  expect(ReportDetailSchema.parse(detail)).toEqual(detail);
  expect(() => ReportDetailSchema.parse({ ...detail, target: { ...detail.target, messages: [detail.target] } })).toThrow();
  expect(() => ReportDetailSchema.parse({ ...detail, target: { ...detail.target, email: "secret@example.invalid" } })).toThrow();
});
