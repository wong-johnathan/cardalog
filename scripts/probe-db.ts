import { Client } from "pg";

// Explicit synthetic target only; never use DATABASE_URL or print connection strings.
const target = process.env.TEST_DATABASE_URL;
if (!target || process.env.CARDALOG_DISPOSABLE_DB !== "1") {
  console.error("BLOCKED: set TEST_DATABASE_URL and CARDALOG_DISPOSABLE_DB=1 for a disposable PostgreSQL database ending _test.");
  process.exitCode = 2;
} else {
  const parsed = new URL(target);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.pathname.endsWith("_test")) {
    console.error("BLOCKED: explicit PostgreSQL database name ending _test required.");
    process.exitCode = 2;
  } else {
    const client = new Client({ connectionString: target, connectionTimeoutMillis: 3000, statement_timeout: 3000 });
    try {
      await client.connect();
      await client.query("BEGIN");
      await client.query("CREATE TEMP TABLE cardalog_probe (id integer PRIMARY KEY) ON COMMIT DROP");
      await client.query("INSERT INTO cardalog_probe VALUES (1)");
      const result = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM cardalog_probe");
      if (result.rows[0]?.count !== "1") throw new Error("Probe mismatch");
      await client.query("ROLLBACK");
      console.log("PASS: real PostgreSQL driver connection, temporary table, insert/read and rollback. Domain migrations/concurrency NOT TESTED.");
    } catch (error) {
      // Codes only: driver messages may contain credentials/hostnames.
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "CONNECTION_OR_QUERY_FAILED";
      console.error(`BLOCKED: disposable PostgreSQL probe failed (${code}). No domain database acceptance claimed.`);
      process.exitCode = 2;
    } finally { await client.end(); }
  }
}
