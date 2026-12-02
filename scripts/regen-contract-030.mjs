import { readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import pg from "pg";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
// Only disposable migration-built catalogue; never learn from a live database.
await withDisposablePostgres({ ...process.env, CARDALOG_DISPOSABLE_DB: "1" }, async url => {
  const c = new pg.Client({ connectionString: url }); await c.connect();
  try {
    const schema = `test_${"0".repeat(32)}`;
    await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
    for (const migration of (await readdir("prisma/migrations")).sort()) if (!migration.includes(".")) await c.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
    const rows = (await c.query(`SELECT CASE n.nspname WHEN $1 THEN 'app' WHEN $2 THEN 'guard' ELSE 'jobs' END scope,
      p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature,p.prosrc body,pg_catalog.pg_get_function_result(p.oid) result,
      l.lanname language,p.prokind::text kind,p.proisstrict strict,p.proleakproof leakproof,p.proparallel::text parallel
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname IN ($1,$2,$3) ORDER BY 1,2`, [schema,`${schema}_guard`,`${schema}_jobs`])).rows;
    const normalize = s => s.replaceAll(`${schema}_guard`,"@guard@").replaceAll(`${schema}_jobs`,"@jobs@").replaceAll(schema,"@app@");
    let prior = {};
    for (const file of ["function-body-contract.json","function-body-contract-019.json","function-body-contract-020.json","function-body-contract-021.json","function-body-contract-022.json","function-body-contract-024.json","function-body-contract-025.json","function-body-contract-027.json","function-body-contract-028.json"]) prior = { ...prior, ...JSON.parse(await readFile(`prisma/${file}`,"utf8")) };
    const delta = {};
    for (const {scope,signature,body,...attrs} of rows) {
      const key = `${scope}.${normalize(signature).replaceAll(" ","")}`;
      const value = { ...attrs, result: normalize(attrs.result), body_sha256: createHash("sha256").update(normalize(body)).digest("hex") };
      if (JSON.stringify(prior[key]) !== JSON.stringify(value)) delta[key] = value;
    }
    if (JSON.stringify(Object.keys(delta)) !== JSON.stringify(["app.ingest_tcgcsv_page_v1(uuid,uuid,bigint,jsonb)"])) {
      throw new Error("TCGCSV_CONTRACT_UNEXPECTED_DELTA: "+Object.keys(delta).join(","));
    }
    await writeFile("prisma/function-body-contract-030.json",JSON.stringify(delta,null,2)+"\n");
    console.log("030 TCGCSV delta",Object.keys(delta));
  } finally { await c.end(); }
});
