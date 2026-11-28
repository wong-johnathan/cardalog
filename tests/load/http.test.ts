import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, totalmem, platform, release } from "node:os";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { withDisposablePostgres } from "../../scripts/disposable-postgres.mjs";
import { withBuiltWeb } from "../../scripts/built-web.mjs";
import { roles } from "../../ops/poc/provision";
import { cataloguePageSql } from "../../src/server/catalogue/query";
import { CatalogueReader } from "../../src/server/catalogue/service";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../src/server/generated/prisma/client";
import { fixtureUuid, fixtureUuidSql } from "./seed-ids";

// Mandatory profile, no shortened/empty-fixture success path. Isolated synthetic
// data only. Runner/NAS evidence is NOT production hardware or mobile acceptance.
const ENTRIES = 100_000, HOLDINGS = 10_000, USERS = 20, STEADY_MS = 600_000;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const variantSql = fixtureUuidSql("'r7-variant-'||n");
const cardSql = fixtureUuidSql("'r7-card-'||n");
const printingSql = fixtureUuidSql("'r7-print-'||n");
const lotSql = fixtureUuidSql("$1::text||'-lot-'||n");
type Metric = { latencies: number[]; errors: number; error_codes: Record<string, number> };

it("AC-041 real built HTTP: 100k catalogue, 10k owner holdings, 20 users, 600 seconds", async () => {
  await withDisposablePostgres(process.env, async url => {
    const webPassword = randomBytes(32).toString("hex");
    const initEnv = { ...process.env, PRISMA_DATABASE_URL: url, POC_INIT_ADMIN: "true", POC_WEB_PASSWORD: webPassword,
      POC_WORKER_PASSWORD: randomBytes(32).toString("hex"), POC_DEMO_CATALOGUE: "true" };
    const init = spawnSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "ops/poc/init.ts"], { env: initEnv, encoding: "utf8", timeout: 120000 });
    expect(init.status, "real full migration + restricted provisioning must succeed").toBe(0);
    const admin = new pg.Client({ connectionString: url }); await admin.connect();
    const identities = Array.from({ length: USERS }, () => ({ user: randomUUID(), session: randomUUID(), token: randomBytes(32).toString("hex") }));
    const variant = fixtureUuid("r7-variant-1");
    try {
      await admin.query("SET search_path TO cardalog_poc");
      // Migrator-only synthetic seeding. Preserve every installed trigger's exact
      // enable mode, re-enable BEFORE starting runtime, and reconcile all rows.
      const triggers = (await admin.query<{ table_name: string; trigger_name: string; mode: string }>(`SELECT cl.relname table_name,t.tgname trigger_name,t.tgenabled mode FROM pg_trigger t JOIN pg_class cl ON cl.oid=t.tgrelid JOIN pg_namespace ns ON ns.oid=cl.relnamespace WHERE ns.nspname=current_schema() AND NOT t.tgisinternal AND t.tgenabled<>'D'`)).rows;
      const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
      await admin.query("BEGIN");
      try {
        for (const t of triggers) await admin.query(`ALTER TABLE ${quote(t.table_name)} DISABLE TRIGGER ${quote(t.trigger_name)}`);
        await admin.query(`INSERT INTO "Card"(id,game_code,name,gameplay_fields) SELECT ${cardSql},(ARRAY['MTG','POKEMON','GA','RIFTBOUND','LORCANA']::"GameCode"[])[1+(n-1)%5],'Synthetic '||lpad(n::text,6,'0'),jsonb_build_object('rarity',CASE WHEN n%10=0 THEN 'rare' ELSE 'common' END,'type','fixture') FROM generate_series(1,$1::int) n`, [ENTRIES]);
        await admin.query(`INSERT INTO "Printing"(id,card_id,set_code,collector_number,language,release_date,faces) SELECT ${printingSql},${cardSql},'SYNTHETIC-R7',n::text,'en','2026-01-01','[]'::jsonb FROM generate_series(1,$1::int) n`, [ENTRIES]);
        await admin.query(`INSERT INTO "Variant" SELECT ${variantSql},${printingSql},'NORMAL','en' FROM generate_series(1,$1::int) n`, [ENTRIES]);
        await admin.query(`INSERT INTO "SourceIdentity" SELECT (ARRAY['MTG','POKEMON','GA','RIFTBOUND','LORCANA']::"GameCode"[])[1+(n-1)%5],'SYNTHETIC:v1','r7-'||n,'VARIANT',${variantSql} FROM generate_series(1,$1::int) n`, [ENTRIES]);
        for (const [index, actor] of identities.entries()) {
          await admin.query('INSERT INTO "User"(id,google_sub) VALUES($1,$2)', [actor.user, `synthetic-r7-${index}`]);
          await admin.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES($1,$2)', [actor.user, `Synthetic load ${index}`]);
          await admin.query('INSERT INTO "Session"(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\')', [actor.session, actor.user, hash(actor.token)]);
          await admin.query(`INSERT INTO "StockVersion"(user_id,variant_id) SELECT $1,${variantSql} FROM generate_series(1,$2::int) n`, [actor.user, index === 0 ? HOLDINGS : 1]);
          await admin.query(`INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) SELECT ${lotSql},$1::uuid,${variantSql},'NM',1,NULL,'UNKNOWN','2026-01-01',${lotSql} FROM generate_series(1,$2::int) n`, [actor.user, index === 0 ? HOLDINGS : 1]);
        }
        // No trigger mode or ACL is changed outside this disposable fixture.
        for (const t of triggers) await admin.query(`ALTER TABLE ${quote(t.table_name)} ENABLE ${t.mode === 'A' ? 'ALWAYS ' : t.mode === 'R' ? 'REPLICA ' : ''}TRIGGER ${quote(t.trigger_name)}`);
        await admin.query("COMMIT");
      } catch (error) { await admin.query("ROLLBACK"); throw error; }
      // This container has 64MiB /dev/shm. Parallel hash plans exhausted DSM
      // (actual53100), before any workload. Bound query-internal parallelism
      // for THIS fixture role only; all20 HTTP users/connections remain real.
      await admin.query('SET max_parallel_workers_per_gather=0');
      await admin.query(`ALTER ROLE "${roles.web}" IN DATABASE "${new URL(url).pathname.slice(1)}" SET max_parallel_workers_per_gather=0`);
      await admin.query("ANALYZE");
      const plans: Record<string, unknown> = {};
      for (const [label, input] of [['unselective', {}], ['selective', {game:'MTG',q:'Synthetic 000',rarity:'common'}]] as const) {
        const sql = cataloguePageSql(input);
        plans[label] = { page: (await admin.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${sql.page}`, sql.values)).rows,
          count: (await admin.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${sql.count}`, sql.countValues)).rows };
      }
      await mkdir('.verification/load', { recursive: true });
      await writeFile('.verification/load/plans.json', JSON.stringify(plans, null, 2));
      expect((await admin.query('SELECT count(*)::int n FROM "Variant"')).rows[0].n).toBe(ENTRIES);
      expect((await admin.query('SELECT count(*)::int n FROM "Lot" WHERE user_id=$1', [identities[0]!.user])).rows[0].n).toBe(HOLDINGS);
      expect((await admin.query(`SELECT count(*)::int n FROM pg_trigger t JOIN pg_class cl ON cl.oid=t.tgrelid JOIN pg_namespace ns ON ns.oid=cl.relnamespace WHERE ns.nspname=current_schema() AND NOT t.tgisinternal AND t.tgenabled='D'`)).rows[0].n).toBe(0);
      const runtimeUrl = new URL(url); runtimeUrl.username = roles.web; runtimeUrl.password = webPassword;
      const runtime = new pg.Client({ connectionString: runtimeUrl.toString() }); await runtime.connect();
      try { await expect(runtime.query('CREATE TABLE public.forbidden_load(id int)')).rejects.toMatchObject({ code: '42501' }); }
      finally { await runtime.end(); }
      const readerDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl.toString() }) });
      try { expect((await new CatalogueReader(readerDb, true).browse()).total).toBe(ENTRIES); }
      catch (error) { throw new Error(`PUBLIC_READER_PREFLIGHT:${error instanceof Error ? error.message.replace(/postgres(?:ql)?:\/\/\S+/g,'[REDACTED]') : 'FAILED'}`); }
      finally { await readerDb.$disconnect(); }
      const metrics: Record<string, Metric> = {};
      let warmupRequests = 0;
      await withBuiltWeb(async env => {
        const origin = env.TEST_BASE_URL!;
        const request = async (path: string, actor: typeof identities[number], body?: unknown) => {
          const response = await fetch(origin + path, { method: body ? "POST" : "GET", headers: {
            cookie: `cardalog_session=${actor.token}`, origin, ...(body ? { "content-type": "application/json" } : {}),
          }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
          const text = await response.text();
          if (response.status !== 200) throw new Error(`HTTP_${response.status}`);
          if (path.startsWith('/api/')) {
            const json = JSON.parse(text);
            if (json.ok !== true || !json.data) throw new Error('INVALID_PAYLOAD');
            return json.data;
          }
          if (!text.includes('Synthetic') || !text.includes('fixture')) throw new Error('EMPTY_SSR');
          return null;
        };
        const anonymous = await fetch(`${origin}/api/collection/lots?variant_id=${variant}`);
        expect(anonymous.status).toBe(401); await anonymous.body?.cancel();
        // Every category has a positive response/content control before timing.
        for (const actor of identities) {
          expect((await request('/api/catalogue', actor)).total).toBe(ENTRIES);
          expect((await request('/api/catalogue?q=Synthetic%20000001', actor)).total).toBe(1);
          expect((await request(`/api/catalogue/cards/${variant}`, actor)).id).toBe(variant);
          expect((await request(`/api/collection/lots?variant_id=${variant}`, actor)).lots.length).toBe(1);
          warmupRequests += 4;
        }
        await request('/catalogue', identities[0]!); await request(`/cards/${variant}`, identities[0]!); warmupRequests += 2;
        const started = performance.now(), deadline = started + STEADY_MS;
        const workers = identities.map(async (actor, userIndex) => {
          let n = userIndex, stockVersion = 0;
          while (performance.now() < deadline) {
            const category = ['catalogue_unselective', 'catalogue_selective', 'detail_api', 'catalogue_ssr', 'detail_ssr', 'private_read', 'quantity_write'][n++ % 7]!;
            const metric = metrics[category] ??= { latencies: [], errors: 0, error_codes: {} };
            const began = performance.now();
            try {
              const path = category === 'catalogue_unselective' ? '/api/catalogue' : category === 'catalogue_selective' ? '/api/catalogue?game=MTG&rarity=common&q=Synthetic%20000' : category === 'detail_api' ? `/api/catalogue/cards/${variant}` : category === 'catalogue_ssr' ? '/catalogue' : category === 'detail_ssr' ? `/cards/${variant}` : `/api/collection/lots${category === 'private_read' ? `?variant_id=${variant}` : ''}`;
              const data = await request(path, actor, category === 'quantity_write' ? { variant_id: variant, condition: 'NM', quantity: 1, expected_stock_version: stockVersion, idempotency_key: randomUUID() } : undefined);
              if (category === 'quantity_write') {
                if (data.current.stock_version !== stockVersion + 1) throw Error('STOCK_RECONCILIATION');
                stockVersion = data.current.stock_version;
              }
              if (category === 'catalogue_unselective' && (data.total !== ENTRIES || data.rows.length !== 24)) throw Error('EMPTY_BROWSE');
              if (category === 'catalogue_selective' && (data.total <= 0 || data.rows.length === 0)) throw Error('EMPTY_SELECTIVE_BROWSE');
              if (category === 'private_read' && data.stock_version !== stockVersion) throw Error('STOCK_RECONCILIATION');
            } catch (error) {
              metric.errors++;
              const message = error instanceof Error ? error.message : '';
              const code = /^(HTTP_[0-9]{3}|INVALID_PAYLOAD|EMPTY_SSR|EMPTY_BROWSE|EMPTY_SELECTIVE_BROWSE|STOCK_RECONCILIATION)$/.test(message) ? message : 'TRANSPORT_OR_VALIDATION';
              metric.error_codes[code] = (metric.error_codes[code] ?? 0) + 1;
            }
            finally { metric.latencies.push(performance.now() - began); }
          }
        });
        await Promise.all(workers);
        const elapsed = performance.now() - started;
        const results = Object.fromEntries(Object.entries(metrics).map(([name, metric]) => {
          const sorted = metric.latencies.sort((a, b) => a - b);
          return [name, { requests: sorted.length, errors: metric.errors, error_codes: metric.error_codes, p95_ms: sorted[Math.ceil(sorted.length * 0.95) - 1], maximum_ms: sorted.at(-1) }];
        }));
        const requests = Object.values(results).reduce((sum, r) => sum + r.requests, 0), errors = Object.values(results).reduce((sum, r) => sum + r.errors, 0);
        const reconciliation = (await admin.query(`SELECT (SELECT count(*)::int FROM "MutationReceipt" WHERE command='InventoryAdd.v1') receipts,(SELECT sum(version)::int FROM "StockVersion") versions,(SELECT sum(quantity)::int FROM "Lot") copies`)).rows[0];
        const report = { profile: { entries: ENTRIES, owner_holdings: HOLDINGS, users: USERS, steady_ms: STEADY_MS, elapsed_ms: elapsed, warmupRequests, concurrency: '20 closed-loop users; no retries; fixture runtime max_parallel_workers_per_gather=0 (64MiB shared-memory cap)', latency: 'full response body, including errors; nearest-rank p95; setup/warmup excluded', hardware: { platform: platform(), release: release(), cpus: cpus().length, memory_bytes: totalmem() }, acceptance: 'synthetic runner evidence only; NOT production/mobile/global AC-041 approval' }, requests, errors, error_rate: errors / requests, results, reconciliation };
        await mkdir('.verification/load', { recursive: true });
        await writeFile('.verification/load/results.json', JSON.stringify(report, null, 2));
        console.log('LOAD_REPORT', JSON.stringify(report));
        expect(elapsed).toBeGreaterThanOrEqual(STEADY_MS);
        expect(Object.keys(results)).toHaveLength(7);
        expect(requests).toBeGreaterThan(USERS * 7);
        const writes = results.quantity_write!.requests - results.quantity_write!.errors;
        expect(reconciliation).toEqual({receipts:writes,versions:writes,copies:HOLDINGS+USERS-1+writes});
        expect(errors / requests).toBeLessThan(0.01);
        for (const [name, r] of Object.entries(results)) {
          expect(r.requests, name).toBeGreaterThan(20);
          expect(r.p95_ms, name).toBeLessThanOrEqual(name.startsWith('private') || name === 'quantity_write' ? 2000 : 1000);
        }
      }, { ...process.env, DATABASE_URL: runtimeUrl.toString(), CATALOGUE_MODE: 'fixture', INVENTORY_PREVIEW_KEY: randomBytes(32).toString('hex') }, {
        sameOriginMutations: true,
        onDiagnostic: diagnostic => writeFile('.verification/load/readiness.json', JSON.stringify(diagnostic, null, 2)),
      });
    } finally { await admin.end(); }
    return 0;
  });
}, 840000);
