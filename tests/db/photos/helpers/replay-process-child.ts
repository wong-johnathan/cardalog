import pg from "pg";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING_${name}`);
  return value;
};
const pool = new pg.Pool({ connectionString: required("CHILD_DB"), options: `-c search_path=${required("CHILD_SCHEMA")}` });
await pool.query("SELECT retention_replay_object_cleanup_v1($1::uuid,$2::bigint,$3::uuid,$4::text)", [
  required("CHILD_QUEUE"), required("CHILD_FENCE"), required("CHILD_REQUEST"), required("CHILD_REASON"),
]);
process.stdout.write("REPLAYED\n");
setInterval(() => {}, 1_000);
