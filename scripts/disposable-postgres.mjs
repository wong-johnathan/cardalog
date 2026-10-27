import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import pg from "pg";

export function validateTestEndpoint(value, optIn) {
  if (optIn !== "1") throw new Error("Explicit CARDALOG_DISPOSABLE_DB=1 required");
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !/^\/[a-zA-Z0-9_]+_test$/.test(url.pathname)) {
    throw new Error("Explicit PostgreSQL database name ending _test required");
  }
  return url;
}

export async function withDisposablePostgres(env, action) {
  if (env.TEST_DATABASE_URL) {
    validateTestEndpoint(env.TEST_DATABASE_URL, env.CARDALOG_DISPOSABLE_DB);
    return action(env.TEST_DATABASE_URL);
  }
  if (env.CARDALOG_DISPOSABLE_DB !== "1") throw new Error("Explicit CARDALOG_DISPOSABLE_DB=1 required");
  if (process.getuid?.() === 0) throw new Error("Embedded PostgreSQL must run as existing non-root user");
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const directory = await mkdtemp(join(tmpdir(), "b1-pg-"));
  const port = await new Promise((resolve, reject) => {
    const server = createServer(); server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const selected = server.address().port;
      server.close((error) => error ? reject(error) : resolve(selected));
    });
  });
  const password = randomBytes(24).toString("hex");
  const cluster = new EmbeddedPostgres({
    databaseDir: join(directory, "data"), user: "cardalog_test", password, port,
    persistent: false, createPostgresUser: false, authMethod: "scram-sha-256",
    // Only this disposable ephemeral test cluster opts out of crash durability:
    // created/destroyed per suite run; no test asserts crash durability.
    // Production configuration and explicitly supplied endpoints are untouched.
    initdbFlags: ["--locale=C", "--lc-messages=C", "--encoding=UTF8", "--no-sync"],
    postgresFlags: ["-h", "127.0.0.1", "-k", directory,
      "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
    onLog: () => {}, onError: (error) => console.error("PostgreSQL:", error),
  });
  try {
    await cluster.initialise();
    await cluster.start();
    // Use the explicit IPv4 loopback, never wrapper defaults (localhost).
    const admin = cluster.getPgClient("postgres", "127.0.0.1");
    await admin.connect();
    try { await admin.query("CREATE DATABASE cardalog_test"); } finally { await admin.end(); }
    const url = `postgres://cardalog_test:${password}@127.0.0.1:${port}/cardalog_test`;
    validateTestEndpoint(url, env.CARDALOG_DISPOSABLE_DB);
    const probe = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
    await probe.connect();
    try {
      const result = await probe.query("SELECT current_setting('server_version_num') AS version");
      if (result.rows[0].version !== "170006") throw new Error("Expected pinned PostgreSQL 17.6");
      console.log("Disposable PostgreSQL server_version_num=170006; loopback driver probe PASS");
    } finally { await probe.end(); }
    return await action(url);
  } finally {
    await cluster.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
