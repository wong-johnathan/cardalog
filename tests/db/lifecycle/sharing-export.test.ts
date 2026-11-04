import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
vi.mock("server-only", () => ({}));
import { database, seed } from "../schema/fixtures";
import { SharingReader } from "../../../src/server/sharing/service";
import { ExportService } from "../../../src/server/exports/service";
import { toTransactionalQueryable } from "../auth/fixture";

test("four sharing combinations are independent, contact-default-off, cost-free, and revocation has no cache reuse", async () => {
  const db = await database();
  try {
    const ids = await seed(db.c);
    await db.c.query('UPDATE "User" SET google_sub=$1 WHERE id=$2', ["synthetic-google", ids.seller]);
    await db.c.query('INSERT INTO "UserProfile" VALUES ($1,\'name\',$2,\'{}\')', [ids.seller, { email: "SECRET_EMAIL", phone: "SECRET_PHONE", cost: "SECRET_COST" }]);
    await db.c.query('INSERT INTO "ShareSetting"(user_id) VALUES ($1)', [ids.seller]);
    const reader = new SharingReader(toTransactionalQueryable(db.c));
    for (const profile_public of [false, true]) for (const inventory_public of [false, true]) {
      await db.c.query('UPDATE "ShareSetting" SET profile_public=$1,inventory_public=$2 WHERE user_id=$3', [profile_public, inventory_public, ids.seller]);
      const profile = reader.profile(ids.seller);
      if (profile_public) expect(await profile).toEqual({ display_name: "name", contacts: {} });
      else await expect(profile).rejects.toThrow("NOT_FOUND");
      const holdings = reader.inventory(ids.seller);
      if (inventory_public) {
        expect(await holdings).toEqual([{ variant_id: ids.variant, game: "MTG", name: "fixture", set_code: "SET", collector_number: "01a", finish: "NORMAL", language: "en", condition: "NM", quantity: "5" }]);
        expect(JSON.stringify(await reader.inventory(ids.seller))).not.toMatch(/cost|lot|provenance|SECRET|receipt/);
      } else await expect(holdings).rejects.toThrow("NOT_FOUND");
    }
    await db.c.query('UPDATE "UserProfile" SET contact_visibility=$1 WHERE user_id=$2', [{ email: true, phone: "true", cost: true }, ids.seller]);
    expect(await reader.profile(ids.seller)).toEqual({ display_name: "name", contacts: { email: "SECRET_EMAIL" } });
    await db.c.query('UPDATE "UserProfile" SET contact_visibility=$1 WHERE user_id=$2', [{ email: false, phone: false }, ids.seller]);
    expect(await reader.profile(ids.seller)).toEqual({ display_name: "name", contacts: {} });
    await db.c.query('UPDATE "ShareSetting" SET profile_public=false WHERE user_id=$1', [ids.seller]);
    await expect(reader.profile(ids.seller)).rejects.toThrow("NOT_FOUND");
    expect(await reader.inventory(ids.seller)).toHaveLength(1);
    await db.c.query('UPDATE "ShareSetting" SET inventory_public=false WHERE user_id=$1', [ids.seller]);
    await expect(reader.inventory(ids.seller)).rejects.toThrow("NOT_FOUND");
    await db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [ids.seller]);
    await expect(reader.profile(ids.seller)).rejects.toThrow("NOT_FOUND");
  } finally { await db.close(); }
});

test("public projections and both exports deny unverified and disabled subjects despite both opt-ins", async () => {
  const db = await database();
  try {
    const ids = await seed(db.c);
    await db.c.query('INSERT INTO "UserProfile" VALUES ($1,\'name\',$2,$3)', [ids.seller, { email: "PRIVATE_CONTACT" }, { email: false, phone: false }]);
    await db.c.query('INSERT INTO "ShareSetting"(user_id,profile_public,inventory_public) VALUES ($1,true,true)', [ids.seller]);
    const q = toTransactionalQueryable(db.c);
    const reader = new SharingReader(q);
    const exporter = new ExportService(q, null);
    const denied = async () => {
      await expect(reader.profile(ids.seller)).rejects.toThrow("NOT_FOUND");
      await expect(reader.inventory(ids.seller)).rejects.toThrow("NOT_FOUND");
      await expect(exporter.csv(ids.seller)).rejects.toThrow("NOT_FOUND");
      await expect(exporter.decklist("MTG", ids.seller)).rejects.toThrow("NOT_FOUND");
    };
    await denied();
    await db.c.query('UPDATE "User" SET google_sub=\'synthetic-verified\' WHERE id=$1', [ids.seller]);
    expect(await reader.profile(ids.seller)).toEqual({ display_name: "name", contacts: {} });
    expect(await exporter.decklist("MTG", ids.seller)).toEqual({ text: "5 fixture\n", omissions: [], omitted_fields: ["printing", "finish", "language", "condition"] });
    await db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [ids.seller]);
    await denied();
  } finally { await db.close(); }
});

test("exports authenticate exact live owner session, aggregate ordinary holdings, and recheck shared opt-in", async () => {
  const db = await database();
  try {
    const ids = await seed(db.c);
    const session = randomUUID();
    await db.c.query('INSERT INTO "Session" VALUES ($1,$2,\'synthetic-hash\',clock_timestamp()+interval \'1 hour\',NULL)', [session, ids.seller]);
    const q = toTransactionalQueryable(db.c);
    const owner = new ExportService(q, { user_id: ids.seller, session_id: session });
    const csv = await owner.csv();
    expect(csv).toContain(ids.variant);
    expect(csv).not.toMatch(/cost|lot|SECRET|proceeds|valuation|contact/);
    await expect(new ExportService(q, { user_id: ids.buyer, session_id: session }).csv()).rejects.toThrow("FORBIDDEN");
    await expect(new ExportService(q, null).csv(ids.seller)).rejects.toThrow("NOT_FOUND");
    await db.c.query('INSERT INTO "ShareSetting" VALUES ($1,false,true,now())', [ids.seller]);
    await db.c.query('UPDATE "User" SET google_sub=\'verified-synthetic\' WHERE id=$1', [ids.seller]);
    expect(await new ExportService(q, null).csv(ids.seller)).toBe(csv);
    await db.c.query('UPDATE "ShareSetting" SET inventory_public=false WHERE user_id=$1', [ids.seller]);
    await expect(new ExportService(q, null).csv(ids.seller)).rejects.toThrow("NOT_FOUND");
    await db.c.query('UPDATE "Session" SET revoked_at=clock_timestamp() WHERE id=$1', [session]);
    await expect(owner.csv()).rejects.toThrow("FORBIDDEN");
  } finally { await db.close(); }
});
