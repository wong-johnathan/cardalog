import { withDisposablePostgres } from "./disposable-postgres.mjs";
let code = 0;
try {
  await withDisposablePostgres(process.env, async () => console.log("Owned PostgreSQL lifecycle PASS"));
} catch (error) {
  console.error("BLOCKED: local PostgreSQL lifecycle failed", error);
  code = 2;
}
process.exit(code);
