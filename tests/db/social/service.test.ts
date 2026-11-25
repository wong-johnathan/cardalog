import { describe, expect, test, vi } from "vitest";
import { socialFixture } from "./fixture";
import { MarketplaceReader } from "../../../src/server/listings/public";

vi.mock("server-only", () => ({}));

describe("B6 social (MESSAGE/TRUST/REPORT/MODERATION recipes)", () => {
  test("enquiry creates a conversation with a system message and buyer watermark, idempotently", async () => {
    const f = await socialFixture();
    try {
      const input = { listing_id: f.ids.listing, idempotency_key: "enquire-1" } as const;
      const first = await f.buyerMessages.enquire(input);
      expect(first.accepted.outcome).toBe("ACCEPTED");
      const thread = first.current;
      expect(thread.buyer_id).toBe(f.ids.buyer);
      expect(thread.seller_id).toBe(f.ids.seller);
      expect(thread.messages.length).toBe(1);
      expect(thread.messages[0]!.kind).toBe("SYSTEM");
      expect(thread.unread_count).toBe(0); // buyer's own watermark already marks it read
      const second = await f.buyerMessages.enquire(input);
      expect(second.receipt_id).toBe(first.receipt_id);
      const n = await f.db.c.query('SELECT count(*)::int n FROM "Conversation" WHERE listing_id=$1 AND buyer_id=$2', [f.ids.listing, f.ids.buyer]);
      expect(n.rows[0].n).toBe(1);
    } finally { await f.close(); }
  });

  test("a seller cannot enquire on their own listing", async () => {
    const f = await socialFixture();
    try {
      await expect(f.sellerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "own" })).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });

  test("non-participants cannot send to or read a thread and must not learn it exists", async () => {
    const f = await socialFixture();
    try {
      const created = await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "c" });
      const cid = created.current.conversation_id;
      await expect(f.thirdMessages.send({ conversation_id: cid, body: "snoop", idempotency_key: "s1" })).rejects.toThrow("NOT_FOUND");
      await expect(f.thirdMessages.readThread(cid)).rejects.toThrow("NOT_FOUND");
    } finally { await f.close(); }
  });

  test("participants can message and read; watermark tracks unread", async () => {
    const f = await socialFixture();
    try {
      const created = await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "t" });
      const cid = created.current.conversation_id;
      const buyerMessage = await f.buyerMessages.send({ conversation_id: cid, body: "is this available?", idempotency_key: "m1" });
      const sellerMessage = await f.sellerMessages.send({ conversation_id: cid, body: "yes it is", idempotency_key: "m2" });
      const buyerView = await f.buyerMessages.readThread(cid);
      expect(buyerView.messages.length).toBe(3); // system + 2 text
      expect(buyerView.unread_count).toBe(1); // seller's reply only
      const sellerView = await f.sellerMessages.readThread(cid);
      expect(sellerView.unread_count).toBe(2); // enquiry SYSTEM + buyer's message (AC-029)
      await f.sellerMessages.read({ conversation_id: cid, last_read_message_id: buyerMessage.accepted.resource_id, idempotency_key: "seller-read" });
      await f.buyerMessages.read({ conversation_id: cid, last_read_message_id: sellerMessage.accepted.resource_id, idempotency_key: "buyer-read" });
      expect((await f.sellerMessages.readThread(cid)).unread_count).toBe(0);
      expect((await f.buyerMessages.readThread(cid)).unread_count).toBe(0);
    } finally { await f.close(); }
  });

  test("a completed participant may leave one review; non-participants cannot", async () => {
    const f = await socialFixture();
    try {
      const rev = await f.sellerTrust.createReview({ reservation_id: f.ids.reservation, rating: 5, body: "smooth deal", idempotency_key: "r1" });
      expect(rev.current.rating).toBe(5);
      // buyer is the other participant, also allowed once.
      const rev2 = await f.buyerTrust.createReview({ reservation_id: f.ids.reservation, rating: 4, body: null, idempotency_key: "r2" });
      expect(rev2.current.rating).toBe(4);
      await expect(f.thirdTrust.createReview({ reservation_id: f.ids.reservation, rating: 3, body: null, idempotency_key: "r3" })).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });

  test("public seller and selected USER moderation trust count reviews received by each participant", async () => {
    const f = await socialFixture();
    try {
      await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1', [f.ids.listing]);
      await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
      await f.db.c.query('ALTER TABLE "UserProfile" DISABLE TRIGGER guard_admit');
      await f.db.c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES($1,$2),($3,$4)', [f.ids.seller, "Seller", f.ids.buyer, "Buyer"]);
      await f.db.c.query('ALTER TABLE "UserProfile" ENABLE TRIGGER guard_admit');
      await f.db.c.query(`GRANT SELECT ON "UserProfile","AuthToken","Printing","Card","PricePoint" TO "${f.role}"`);
      await f.buyerTrust.createReview({ reservation_id: f.ids.reservation, rating: 5, body: "buyer about seller", idempotency_key: "direction-buyer" });
      await f.sellerTrust.createReview({ reservation_id: f.ids.reservation, rating: 1, body: "seller about buyer", idempotency_key: "direction-seller" });
      const { MarketplaceReader } = await import("../../../src/server/listings/public");
      const listing = await new MarketplaceReader(f.runtime).read(f.ids.listing);
      expect(listing.seller).toMatchObject({ completed_review_count: 1, completed_rating_sum: 5 });
      for (const [targetId, count, sum] of [[f.ids.seller, 1, 5], [f.ids.buyer, 1, 1]] as const) {
        const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: targetId, reason: "direction", idempotency_key: `direction-${targetId}` });
        const detail = await f.operatorModeration.listReports(report.current.report_id);
        expect(detail.target).toMatchObject({ completed_review_count: count, completed_rating_sum: sum });
      }
    } finally { await f.close(); }
  });

  test("references reject self and accept non-self", async () => {
    const f = await socialFixture();
    try {
      await expect(f.sellerTrust.createReference({ subject_id: f.ids.seller, body: "self", idempotency_key: "rf1" })).rejects.toThrow("FORBIDDEN");
      const ref = await f.sellerTrust.createReference({ subject_id: f.ids.buyer, body: "good buyer", idempotency_key: "rf2" });
      expect(ref.current.author_id).toBe(f.ids.seller);
      expect(ref.current.subject_id).toBe(f.ids.buyer);
    } finally { await f.close(); }
  });

  test("reports are ordinary-user creatable but the queue is operator-only", async () => {
    const f = await socialFixture();
    try {
      const rep = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "misleading photo", idempotency_key: "rp1" });
      expect(rep.current.status).toBe("OPEN");
      await expect(f.buyerModeration.listReports()).rejects.toThrow("FORBIDDEN");
      const reports = await f.operatorModeration.listReports();
      expect(reports.some((r) => r.report_id === rep.current.report_id)).toBe(true);
    } finally { await f.close(); }
  });

  test.each([2, 3])("an operator can hide a reported positive-stock listing (%i); a non-operator cannot act", async quantity => {
    const f = await socialFixture();
    try {
      await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Listing" SET quantity=$2 WHERE id=$1', [f.ids.listing, quantity]);
      await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
      const before = (await f.db.c.query('SELECT quantity,status,version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows[0];
      const protectedBefore = (await f.db.c.query(`SELECT
        (SELECT coalesce(sum(quantity),0)::int FROM "Lot" WHERE user_id=$1) lot_quantity,
        (SELECT count(*)::int FROM "Reservation" WHERE seller_id=$1) reservations`, [f.ids.seller])).rows[0];
      expect(before).toMatchObject({ quantity, status: "ACTIVE" });
      let marketplace: MarketplaceReader | undefined;
      if (quantity === 3) {
        await f.db.c.query('ALTER TABLE "UserProfile" DISABLE TRIGGER guard_admit');
        await f.db.c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES($1,\'Seller\') ON CONFLICT (user_id) DO NOTHING', [f.ids.seller]);
        await f.db.c.query('ALTER TABLE "UserProfile" ENABLE TRIGGER guard_admit');
        await f.db.c.query(`GRANT SELECT ON "UserProfile","AuthToken","Printing","Card","PricePoint" TO "${f.role}"`);
        marketplace = new MarketplaceReader(f.runtime);
        expect((await marketplace.read(f.ids.listing)).quantity).toBe(3);
      }
      const rep = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "prohibited", idempotency_key: "rp2" });
      await expect(f.buyerModeration.act({ report_id: rep.current.report_id, action: "HIDE_LISTING", reason: "hide it", idempotency_key: "a1" })).rejects.toThrow("FORBIDDEN");
      const act = await f.operatorModeration.act({ report_id: rep.current.report_id, action: "HIDE_LISTING", reason: "hide it", idempotency_key: "a2" });
      expect(act.current.action).toBe("HIDE_LISTING");
      const listing = await f.db.c.query('SELECT quantity,status,version FROM "Listing" WHERE id=$1', [f.ids.listing]);
      expect(listing.rows[0]).toEqual({ quantity: 0, status: "CLOSED", version: before.version + 1 });
      const report = await f.db.c.query('SELECT status FROM "Report" WHERE id=$1', [rep.current.report_id]);
      expect(report.rows[0].status).toBe("RESOLVED");
      expect((await f.db.c.query(`SELECT
        (SELECT coalesce(sum(quantity),0)::int FROM "Lot" WHERE user_id=$1) lot_quantity,
        (SELECT count(*)::int FROM "Reservation" WHERE seller_id=$1) reservations`, [f.ids.seller])).rows[0]).toEqual(protectedBefore);
      expect((await f.db.c.query(
        'SELECT report_id,operator_id,action,effect,reason FROM "ModerationAction" WHERE id=$1',
        [act.current.action_id],
      )).rows[0]).toEqual({
        report_id: rep.current.report_id,
        operator_id: f.operator,
        action: "HIDE_LISTING",
        effect: "HIDE_LISTING",
        reason: "hide it",
      });
      expect((await f.db.c.query(
        'SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ModerationAct.v1\' AND resource_id=$1',
        [act.current.action_id],
      )).rows[0].n).toBe(1);
      expect((await f.operatorModeration.listReports(rep.current.report_id)).actions).toEqual([act.current]);
      if (marketplace) {
        await expect(marketplace.read(f.ids.listing)).rejects.toThrow("NOT_FOUND");
        expect((await marketplace.browse({ game: "ALL", q: "", page: 1, page_size: 24 })).rows)
          .not.toEqual(expect.arrayContaining([expect.objectContaining({ listing_id: f.ids.listing })]));
      }
    } finally { await f.close(); }
  });

  test("hiding an already-closed listing is denied atomically", async () => {
    const f = await socialFixture();
    try {
      await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Listing" SET quantity=0,status=\'CLOSED\',version=9 WHERE id=$1', [f.ids.listing]);
      await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
      const report = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "already hidden", idempotency_key: "closed-report" });
      await expect(f.operatorModeration.act({ report_id: report.current.report_id, action: "HIDE_LISTING", reason: "confirm hidden", idempotency_key: "closed-action" }))
        .rejects.toThrow("moderation scope denied");
      expect((await f.db.c.query('SELECT quantity,status,version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows[0])
        .toEqual({ quantity: 0, status: "CLOSED", version: 9 });
      expect((await f.db.c.query('SELECT status FROM "Report" WHERE id=$1', [report.current.report_id])).rows[0].status).toBe("OPEN");
      expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ModerationAct.v1\'')).rows[0].n).toBe(0);
    } finally { await f.close(); }
  });

  test("an operator can disable a reported user and revoke their sessions", async () => {
    const f = await socialFixture();
    try {
      const rep = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.third, reason: "harassment", idempotency_key: "rp3" });
      const act = await f.operatorModeration.act({ report_id: rep.current.report_id, action: "DISABLE_USER", reason: "ban", idempotency_key: "a3" });
      expect(act.current.action).toBe("DISABLE_USER");
      const user = await f.db.c.query('SELECT disabled_at IS NOT NULL disabled FROM "User" WHERE id=$1', [f.third]);
      expect(user.rows[0].disabled).toBe(true);
      const sessions = await f.db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1 AND revoked_at IS NULL', [f.third]);
      expect(sessions.rows[0].n).toBe(0);
    } finally { await f.close(); }
  });

  test("operator report detail returns only the selected message", async () => {
    const f = await socialFixture();
    try {
      const conversation = await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "detail-thread" });
      const selected = await f.buyerMessages.send({ conversation_id: conversation.current.conversation_id, body: "selected body", idempotency_key: "detail-selected" });
      await f.sellerMessages.send({ conversation_id: conversation.current.conversation_id, body: "neighbor body", idempotency_key: "detail-neighbor" });
      const report = await f.buyerModeration.createReport({ target_kind: "MESSAGE", target_id: selected.accepted.resource_id, reason: "selected report", idempotency_key: "detail-report" });
      const detail = await f.operatorModeration.listReports(report.current.report_id);
      expect(detail.target).toMatchObject({ target_kind: "MESSAGE", message_id: selected.accepted.resource_id, body: "selected body" });
      expect(JSON.stringify(detail)).not.toContain("neighbor body");
      expect(detail.actions).toEqual([]);
      await expect(f.buyerModeration.listReports(report.current.report_id)).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });

  test("operator listing report detail reloads persisted report-scoped audit", async () => {
    const f = await socialFixture();
    try {
      const report = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "listing report", idempotency_key: "audit-report" });
      const action = await f.operatorModeration.act({ report_id: report.current.report_id, action: "HIDE_LISTING", reason: "hide", idempotency_key: "audit-action" });
      const detail = await f.operatorModeration.listReports(report.current.report_id);
      expect(detail.target).toMatchObject({ target_kind: "LISTING", listing_id: f.ids.listing, seller_id: f.ids.seller });
      expect(detail.actions).toEqual([action.current]);
      for (const forbidden of ["unit_cost", "lot", "contact", "email", "token", "message"]) expect(JSON.stringify(detail)).not.toContain(forbidden);
    } finally { await f.close(); }
  });
});
