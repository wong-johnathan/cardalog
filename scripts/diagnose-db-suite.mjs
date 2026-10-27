import { spawn } from "node:child_process";
import pg from "pg";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
let code = 2;
try {
  code = await withDisposablePostgres(process.env, async (url) => {
    const observer = new pg.Client({connectionString:url,connectionTimeoutMillis:3000,query_timeout:5000});
    await observer.connect();
    const child = spawn("node_modules/.bin/vitest",["run","--config","vitest.suites.config.ts",...process.argv.slice(2)],{stdio:"inherit",env:{...process.env,CARDALOG_TEST_SUITE:"db",TEST_DATABASE_URL:url}});
    let checking = false;
    const check = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {console.log("DB_DIAGNOSTIC",JSON.stringify((await observer.query("SELECT state,wait_event_type,wait_event,count(*)::int n FROM pg_stat_activity WHERE datname=current_database() GROUP BY 1,2,3 ORDER BY 1,2,3")).rows));}
      catch (error) {console.log("DB_DIAGNOSTIC_ERROR",error.message);}
      finally {checking=false;}
    },15000);
    const timeout = setTimeout(() => child.kill("SIGTERM"),600000);
    try {return await new Promise((resolve,reject) => {child.on("error",reject);child.on("close",(status) => resolve(status??2));});}
    finally {clearInterval(check);clearTimeout(timeout);await observer.end();}
  });
} catch (error) {console.error(error.message);}
process.exit(code);
