import { readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import pg from "pg";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";

// Explicit reviewed 024 routine set, generated only from all checked-in migrations
// on a new disposable installation; never from runtime catalogue drift.
await withSuiteGate(async () => {
  await waitForQuietWindow();
  await withDisposablePostgres({ ...process.env, CARDALOG_DISPOSABLE_DB: "1" }, async url => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      const schema = `test_${"0".repeat(32)}`;
      await c.query(`CREATE SCHEMA "${schema}"`);
      await c.query(`SET search_path TO "${schema}"`);
      for (const migration of (await readdir("prisma/migrations")).sort()) {
        if (!migration.includes(".")) await c.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
      }
      const rows = (await c.query(`SELECT CASE n.nspname WHEN $1 THEN 'app' ELSE 'guard' END scope,
        p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature, p.prosrc body,
        pg_catalog.pg_get_function_result(p.oid) result, l.lanname language, p.prokind::text kind,
        p.proisstrict strict, p.proleakproof leakproof, p.proparallel::text parallel
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
        WHERE (n.nspname=$1 AND p.proname IN ('finish_cleanup_handover_v1','seal_message_v1','enter_message_v1','enter_moderation_v1'))
          OR (n.nspname=$2 AND p.proname='auth_admit_v1') ORDER BY 1,2`, [schema, `${schema}_guard`])).rows;
      if (rows.length !== 5) throw new Error("024 routine inventory mismatch");
      const normalize = value => value.replaceAll(`${schema}_guard`, "@guard@").replaceAll(`${schema}_jobs`, "@jobs@").replaceAll(schema, "@app@");
      const contract = Object.fromEntries(rows.map(({ scope, signature, body, ...attrs }) => [
        `${scope}.${normalize(signature).replaceAll(" ", "")}`, { ...attrs, result: normalize(attrs.result), body_sha256: createHash("sha256").update(normalize(body)).digest("hex") },
      ]));
      await writeFile("prisma/function-body-contract-024.json", JSON.stringify(contract, null, 2) + "\n");
      console.log(`024 exact body hashes: ${Object.keys(contract).join(", ")}`);
    } finally { await c.end(); }
  });
});
