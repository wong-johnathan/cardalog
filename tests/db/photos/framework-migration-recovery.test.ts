import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { expect, test } from "vitest";
import { seed } from "../schema/fixtures";

const names = {
  m25: "202610290025_deletion_compaction",
  m26: "202610290026_listingphoto_position_deferrable",
  m27: "202610290027_listingphoto_cleanup_enqueue",
} as const;
const checksum = (sql: string) => createHash("sha256").update(sql).digest("hex");

test("Prisma framework recovers targeted 025 to 026 to 027 lock failures with ledger and fixture reconciliation", async () => {
  await mkdir(".verification", { recursive: true });
  const directory = await mkdtemp(resolve(".verification/f3-framework-"));
  const schema = `f3fw_${randomUUID().replaceAll("-", "")}`;
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  const blocker = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect(); await blocker.connect();
  const url = new URL(process.env.TEST_DATABASE_URL!); url.searchParams.set("schema", schema);
  const cli = (...args: string[]) => {
    const result = spawnSync(resolve("node_modules/.bin/prisma"), [...args, "--config", `${directory}/prisma.config.ts`], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, PRISMA_DATABASE_URL: url.toString() },
    });
    if (result.error) throw result.error;
    return { code: result.status, output: result.stdout + result.stderr };
  };
  try {
    await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
    await blocker.query(`SET search_path TO "${schema}"`);
    await mkdir(`${directory}/migrations`);
    for (const name of (await readdir("prisma/migrations")).filter((name) => /^\d{12}_/.test(name) && name <= names.m25).sort()) {
      await cp(`prisma/migrations/${name}`, `${directory}/migrations/${name}`, { recursive: true });
    }
    await cp("prisma/schema.prisma", `${directory}/schema.prisma`);
    await writeFile(`${directory}/prisma.config.ts`, `import { defineConfig } from "prisma/config";\nexport default defineConfig({schema:"./schema.prisma",migrations:{path:"./migrations"},datasource:{url:process.env.PRISMA_DATABASE_URL!}});\n`);
    expect(cli("migrate", "deploy").code).toBe(0);

    const first = await seed(c);
    const fixtures = [first];
    for (let index = 1; index < 4; index++) fixtures.push(await seed(c, {
      seller: first.seller, principal: first.principal, name: `fixture-${index}`,
    }));
    const photoIds = Array.from({ length: 18 }, () => randomUUID());
    await c.query("BEGIN");
    await c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    for (let index = 0; index < 15; index++) await c.query(
      'INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at) VALUES($1,$2,$3,$4,$5,\'etag\',4,clock_timestamp())',
      [photoIds[index], fixtures[0]!.listing, `fixture-${photoIds[index]}`, index, `full-${index}`],
    );
    await c.query('INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,upload_token_hash,upload_token_expires_at) VALUES($1,$2,$3,0,\'pending\',\'hash\',clock_timestamp()+interval \'1 hour\')',
      [photoIds[15], fixtures[1]!.listing, `fixture-${photoIds[15]}`]);
    for (let index = 0; index < 2; index++) await c.query(
      'INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at) VALUES($1,$2,$3,$4,$5,\'etag\',4,clock_timestamp())',
      [photoIds[16 + index], fixtures[2]!.listing, `fixture-${photoIds[16 + index]}`, index * 2, `sparse-${index}`],
    );
    await c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
    await c.query("COMMIT");
    const before = (await c.query('SELECT id,listing_id,object_key,position,label,etag,byte_size::text,finalized_at,upload_token_hash,upload_token_expires_at FROM "ListingPhoto" ORDER BY id')).rows;

    for (const migration of [names.m26, names.m27]) {
      await cp(`prisma/migrations/${migration}`, `${directory}/migrations/${migration}`, { recursive: true });
      await blocker.query("BEGIN");
      await blocker.query(`LOCK TABLE ${migration === names.m26 ? '"ListingPhoto"' : '"PhysicalCleanupQueue"'} IN ACCESS SHARE MODE`);
      expect(cli("migrate", "deploy").code).not.toBe(0);
      expect((await c.query('SELECT count(*)::int n FROM "_prisma_migrations" WHERE migration_name=$1 AND finished_at IS NULL AND rolled_back_at IS NULL', [migration])).rows[0].n).toBe(1);
      await blocker.query("ROLLBACK");
      expect(cli("migrate", "deploy").code).not.toBe(0);
      expect(cli("migrate", "resolve", "--rolled-back", migration).code).toBe(0);
      expect(cli("migrate", "deploy").code).toBe(0);
      expect((await c.query('SELECT rolled_back_at IS NOT NULL rolled_back,finished_at IS NOT NULL finished FROM "_prisma_migrations" WHERE migration_name=$1 ORDER BY started_at', [migration])).rows)
        .toEqual([{ rolled_back: true, finished: false }, { rolled_back: false, finished: true }]);
      expect((await c.query('SELECT id,listing_id,object_key,position,label,etag,byte_size::text,finalized_at,upload_token_hash,upload_token_expires_at FROM "ListingPhoto" ORDER BY id')).rows).toEqual(before);
    }

    const expected = new Map<string, string>();
    for (const migration of [names.m25, names.m26, names.m27]) expected.set(migration, checksum(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8")));
    const ledger = (await c.query<{ migration_name: string; checksum: string }>('SELECT migration_name,checksum FROM "_prisma_migrations" WHERE migration_name=ANY($1::text[]) AND finished_at IS NOT NULL ORDER BY migration_name', [[...expected.keys()]])).rows;
    expect(ledger).toEqual([...expected].map(([migration_name, value]) => ({ migration_name, checksum: value })));
    expect((await c.query('SELECT listing_id,count(*)::int n,count(finalized_at)::int finalized FROM "ListingPhoto" GROUP BY listing_id ORDER BY n DESC,listing_id')).rows)
      .toEqual(expect.arrayContaining([{ listing_id: fixtures[0]!.listing, n: 15, finalized: 15 }, { listing_id: fixtures[1]!.listing, n: 1, finalized: 0 }, { listing_id: fixtures[2]!.listing, n: 2, finalized: 2 }]));
    expect((await c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE listing_id=$1', [fixtures[3]!.listing])).rows[0].n).toBe(0);
  } finally {
    await blocker.query("ROLLBACK").catch(() => {}); await c.query("ROLLBACK").catch(() => {});
    for (const name of [schema, `${schema}_guard`, `${schema}_jobs`]) await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`).catch(() => {});
    await blocker.end(); await c.end(); await rm(directory, { recursive: true, force: true });
  }
}, 120000);
