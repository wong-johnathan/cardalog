import { readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import pg from "pg";
import { withDisposablePostgres } from "./disposable-postgres.mjs";

// Generates prisma/function-body-contract-021.json: ONLY the routines whose
// installed body/attributes changed or that are new relative to the merged
// base+019+020 contract. Reads 001..021 on a disposable install; never learns
// a baseline from a live DB.
const env = { ...process.env, CARDALOG_DISPOSABLE_DB: "1" };
await withDisposablePostgres(env, async (url) => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const schema = `test_${"0".repeat(32)}`;
  await c.query(`CREATE SCHEMA "${schema}"`);
  await c.query(`SET search_path TO "${schema}"`);
  for (const migration of (await readdir("prisma/migrations")).sort()) {
    if (migration.includes(".")) continue;
    await c.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
  }
  const rows = (await c.query(`SELECT CASE n.nspname WHEN $1 THEN 'app' WHEN $2 THEN 'guard' ELSE 'jobs' END scope,
    p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature, p.prosrc body,
    pg_catalog.pg_get_function_result(p.oid) result, l.lanname language, p.prokind::text kind,
    p.proisstrict strict, p.proleakproof leakproof, p.proparallel::text parallel
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname IN ($1,$2,$3) ORDER BY 1,2`, [schema, `${schema}_guard`, `${schema}_jobs`])).rows;
  const normalize = (value) => value.replaceAll(`${schema}_guard`, "@guard@").replaceAll(`${schema}_jobs`, "@jobs@").replaceAll(schema, "@app@");
  const full = Object.fromEntries(rows.map(({ scope, signature, body, ...attrs }) =>
    [`${scope}.${normalize(signature).replaceAll(" ", "")}`, { ...attrs, result: normalize(attrs.result), body_sha256: createHash("sha256").update(normalize(body)).digest("hex") }]));
  const base = JSON.parse(await readFile("prisma/function-body-contract.json", "utf8"));
  const r19 = JSON.parse(await readFile("prisma/function-body-contract-019.json", "utf8"));
  const r20 = JSON.parse(await readFile("prisma/function-body-contract-020.json", "utf8"));
  const merged = { ...base, ...r19, ...r20 };
  const repair = {};
  for (const [key, attrs] of Object.entries(full)) {
    const prev = merged[key];
    if (!prev || JSON.stringify(prev) !== JSON.stringify(attrs)) repair[key] = attrs;
  }
  await writeFile("prisma/function-body-contract-021.json", JSON.stringify(repair, null, 2) + "\n");
  console.log(`repair-021: ${Object.keys(repair).length} routines`);
  console.log(Object.keys(repair).join("\n"));
  await c.end();
});
