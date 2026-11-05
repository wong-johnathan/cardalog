import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { expect, test } from "vitest";

const migration = "202610290027_listingphoto_cleanup_enqueue";

test("027 actual framework refuses checksum-correct 026 ledger with wrong installed position-key columns and safely retries", async () => {
  const directory = await mkdtemp(resolve(".verification/f3-predecessor-"));
  const schema = `f3pre_${randomUUID().replaceAll("-", "")}`;
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
  const url = new URL(process.env.TEST_DATABASE_URL!); url.searchParams.set("schema", schema);
  const cli = (...args: string[]) => {
    const result = spawnSync(resolve("node_modules/.bin/prisma"), ["migrate", ...args, "--config", `${directory}/prisma.config.ts`], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, PRISMA_DATABASE_URL: url.toString() },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) console.error(result.stdout + result.stderr);
    return result.status;
  };
  try {
    await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
    await mkdir(`${directory}/migrations`);
    for (const name of (await readdir("prisma/migrations")).filter((name) => /^\d{12}_/.test(name) && name <= "202610290026_listingphoto_position_deferrable").sort()) {
      await cp(`prisma/migrations/${name}`, `${directory}/migrations/${name}`, { recursive: true });
    }
    await cp("prisma/schema.prisma", `${directory}/schema.prisma`);
    await writeFile(`${directory}/prisma.config.ts`, `import { defineConfig } from "prisma/config"; export default defineConfig({schema:"./schema.prisma",migrations:{path:"./migrations"},datasource:{url:process.env.PRISMA_DATABASE_URL!}});`);
    expect(cli("deploy")).toBe(0);
    await c.query('ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_listing_id_position_key", ADD CONSTRAINT "ListingPhoto_listing_id_position_key" UNIQUE(listing_id,id) DEFERRABLE INITIALLY IMMEDIATE');
    await cp(`prisma/migrations/${migration}`, `${directory}/migrations/${migration}`, { recursive: true });
    expect(cli("deploy")).not.toBe(0);
    expect((await c.query("SELECT finished_at IS NOT NULL finished FROM \"_prisma_migrations\" WHERE migration_name=$1 ORDER BY started_at", [migration])).rows)
      .toEqual([{ finished: false }]);
    expect((await c.query("SELECT to_regprocedure('listing_photo_remove_enqueue_v1(uuid,uuid[])') IS NOT NULL installed")).rows[0].installed).toBe(false);
    await c.query('ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_listing_id_position_key", ADD CONSTRAINT "ListingPhoto_listing_id_position_key" UNIQUE(listing_id,position) DEFERRABLE INITIALLY IMMEDIATE');
    expect(cli("deploy")).not.toBe(0);
    expect(cli("resolve", "--rolled-back", migration)).toBe(0);
    expect(cli("deploy")).toBe(0);
    expect((await c.query("SELECT to_regprocedure('listing_photo_remove_enqueue_v1(uuid,uuid[])') IS NOT NULL installed")).rows[0].installed).toBe(true);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    for (const name of [schema, `${schema}_guard`, `${schema}_jobs`]) await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`).catch(() => {});
    await c.end(); await rm(directory, { recursive: true, force: true });
  }
}, 120000);
