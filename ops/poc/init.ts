import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { provision } from './provision';

if(process.env.POC_INIT_ADMIN!=='true') throw new Error('EXPLICIT_ADMIN_INIT_REQUIRED');
const url=new URL(process.env.PRISMA_DATABASE_URL!);
url.searchParams.set('schema','cardalog_poc');
const c=new pg.Client({connectionString:url.toString()});
await c.connect();
try {
  await c.query("SELECT pg_advisory_lock(hashtextextended('cardalog-poc-init',0))");
  const migration=spawnSync('node_modules/.bin/prisma',['migrate','deploy'],{env:{...process.env,PRISMA_DATABASE_URL:url.toString()},stdio:'pipe',encoding:'utf8'});
  // Prisma diagnostics can contain connection strings. Retain status only.
  if(migration.status!==0) throw new Error('POC_MIGRATION_FAILED: inspect schema/history with an administrator; no runtime started');
  await c.query('SET search_path TO cardalog_poc');
  await provision(c,process.env);
  console.log('PoC forward migrations and restricted role provisioning complete');
} catch(error) {
  console.error(error instanceof Error ? error.message.replace(/postgres(?:ql)?:\/\/\S+/g,'[REDACTED]') : 'INIT_FAILED');
  process.exitCode=1;
} finally { await c.end(); }
