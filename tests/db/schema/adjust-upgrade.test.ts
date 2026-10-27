import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";

it("019 upgrades an existing 017/018 planner preserving owner, ACL and all other code", async () => {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  const schema = `upgrade_${randomUUID().replaceAll("-", "")}`;
  try {
    await c.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
    const migrations = (await readdir("prisma/migrations")).filter(n => !n.includes(".")).sort();
    const read = (name: string) => readFile(`prisma/migrations/${name}/migration.sql`, "utf8");
    for (const name of migrations.slice(0, 17)) await c.query(await read(name));
    const query = () => c.query("SELECT p.prosrc, p.proowner::text, p.proacl::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname='plan_adjust_v1'", [schema]);
    const original = (await query()).rows[0];
    expect(original.prosrc).not.toContain("'prior_revision_id',v_cur_rev");
    await c.query(await read(migrations[17]!));
    expect((await query()).rows[0]).toEqual(original);
    await c.query(await read(migrations[18]!));
    const repaired = (await query()).rows[0];
    expect(repaired.proowner).toBe(original.proowner);
    expect(repaired.proacl).toBe(original.proacl);
    expect(repaired.prosrc).toBe(original.prosrc.replace(" AND rr.id<>c.target;", ";").replace("'new_revision',v_new_rev,", "'new_revision',v_new_rev,'prior_revision_id',v_cur_rev,"));
    const normalized = repaired.prosrc.replaceAll(`${schema}_guard`, "@guard@").replaceAll(`${schema}_jobs`, "@jobs@").replaceAll(schema, "@app@");
    console.log("019 installed catalogue plan_adjust_v1 body_sha256=" + createHash("sha256").update(normalized).digest("hex"));
    const installed = (await c.query("SELECT prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND proname='admit_v1'", [`${schema}_guard`])).rows[0].prosrc as string;
    console.log("019 installed catalogue admit_v1 body_sha256=" + createHash("sha256").update(installed.replaceAll(`${schema}_guard`, "@guard@").replaceAll(`${schema}_jobs`, "@jobs@").replaceAll(schema, "@app@")).digest("hex"));
  } finally {
    await c.query("ROLLBACK");
    for (const name of [schema, `${schema}_guard`, `${schema}_jobs`]) await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await c.end();
  }
});
