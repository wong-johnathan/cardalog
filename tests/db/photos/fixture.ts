import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { PhotosService, type FetchedObject } from "../../../src/server/photos/service";
import { verifyPresignedPut, type PresignConfig } from "../../../src/server/photos/s3";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { provisionJobOwner } from "../../../prisma/provision-job-owner";
import { provisionDeletionOwner } from "../../../prisma/provision-deletion-owner";
import { kernelFixture } from "../transactions/kernel-fixture";

export type SyntheticOperationLedger = Readonly<{
  holdNext: (kind: "PUT" | "COPY") => void;
  waitForAdmission: (kind: "PUT" | "COPY") => Promise<void>;
  active: () => readonly Readonly<{ kind: "PUT" | "COPY"; key: string }>[];
  admissions: () => readonly Readonly<{ kind: "PUT" | "COPY"; key: string; state: "ACTIVE" | "COMPLETED" }>[];
  mapGeneration: (handle: string, generation: string, keys: readonly string[]) => void;
  closeGeneration: (handle: string, generation: string, nonce: string) => Readonly<{ closed_at: string; proof: string }>;
  verifyClosure: (handle: string, generation: string, nonce: string, closedAt: string, proof: string) => boolean;
  completeAbsence: (handle: string, generation: string, nonce: string, closedAt: string) => Readonly<{ observed_at: string; proof: string }>;
  verifyAbsence: (handle: string, generation: string, nonce: string, closedAt: string, observedAt: string, proof: string) => boolean;
  releaseAll: () => void;
}>;

// Disposable S3-compatible object store: verifies SigV4 presigned PUTs against
// the real verifyPresignedPut implementation (not a stub), stores bodies in
// memory, serves them back on GET with a content-derived ETag, and supports
// DELETE for orphan control. This is the "real upload boundary" the B5 contract
// requires before claiming the object-storage port passed.
function startObjectStore(cfg: { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string }): Promise<{ server: Server; endpoint: string; keys: () => string[]; deletes: () => string[]; bytes: (key: string) => Buffer | undefined; seedObject: (key:string,bytes:Buffer) => void; promote: (source: string, final: string, expectedEtag: string, expectedSize: number) => FetchedObject | null; operationLedger: SyntheticOperationLedger }> {
  const store = new Map<string, Buffer>();
  const deleted: string[] = [];
  const holds: ("PUT" | "COPY")[] = [];
  const active = new Map<string, { kind: "PUT" | "COPY"; key: string; release: () => void }>();
  const admissions: { kind: "PUT" | "COPY"; key: string; state: "ACTIVE" | "COMPLETED" }[] = [];
  const admissionWaiters = new Map<"PUT" | "COPY", (() => void)[]>();
  const generations = new Map<string, { handle: string; generation: string; keys: Set<string>; closedAt?: string }>();
  const proofKey = randomBytes(32);
  const generationId = (handle: string, generation: string) => `${handle}\0${generation}`;
  const sign = (...parts: string[]) => createHmac("sha256", proofKey).update(parts.join("\0")).digest("hex");
  const isClosed = (key: string) => [...generations.values()].some((generation) => generation.closedAt && generation.keys.has(key));
  const begin = (kind: "PUT" | "COPY", key: string) => {
    if (isClosed(key)) return null;
    const index = holds.indexOf(kind);
    const held = index >= 0;
    if (held) holds.splice(index, 1);
    const id = randomUUID();
    const record: { kind: "PUT" | "COPY"; key: string; state: "ACTIVE" | "COMPLETED" } = { kind, key, state: "ACTIVE" };
    admissions.push(record);
    let work: (() => void) | undefined, releaseRequested = !held;
    const release = () => {
      releaseRequested = true;
      if (!work) return;
      active.delete(id);
      record.state = "COMPLETED";
      const execute = work; work = undefined; execute();
    };
    active.set(id, { kind, key, release });
    for (const resolve of admissionWaiters.get(kind) ?? []) resolve();
    admissionWaiters.delete(kind);
    return (complete: () => void) => { work = complete; if (releaseRequested) release(); };
  };
  const etag = (buf: Buffer) => `"${createHash("sha256").update(buf).digest("hex")}"`;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", cfg.endpoint);
    const key = url.pathname.slice(`/${cfg.bucket}/`.length);
    if (req.method === "PUT") {
      const copySource = req.headers["x-amz-copy-source"];
      const copyMatch = req.headers["x-amz-copy-source-if-match"];
      if (typeof copySource === "string") {
        const sourceKey = decodeURIComponent(copySource).slice(`/${cfg.bucket}/`.length);
        const source = store.get(sourceKey);
        if (!source || copyMatch !== etag(source)) { res.writeHead(412); res.end(); return; }
        const finish = begin("COPY", key);
        if (!finish) { res.writeHead(409); res.end("GenerationClosed"); return; }
        finish(() => { store.set(key, Buffer.from(source)); res.writeHead(200, { etag: etag(source) }); res.end(); });
        return;
      }
      const fullUrl = `${cfg.endpoint.replace(/\/$/, "")}${req.url}`;
      if (!verifyPresignedPut(cfg, fullUrl, key, Date.now())) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("SignatureDoesNotMatch");
        return;
      }
      const finish = begin("PUT", key);
      if (!finish) { res.writeHead(409); res.end("GenerationClosed"); return; }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        finish(() => { store.set(key, body); res.writeHead(200, { etag: etag(body) }); res.end(); });
      });
      return;
    }
    if (req.method === "GET") {
      const body = store.get(key);
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream", etag: etag(body), "content-length": String(body.length) });
      res.end(body);
      return;
    }
    if (req.method === "DELETE") {
      deleted.push(key);
      store.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        endpoint: `http://127.0.0.1:${port}`,
        keys: () => [...store.keys()],
        deletes: () => [...deleted],
        bytes: (key) => store.get(key),
        seedObject: (key,bytes) => store.set(key,Buffer.from(bytes)),
        promote: (source, final, expectedEtag, expectedSize) => {
          const body = store.get(source);
          if (!body || etag(body) !== expectedEtag || body.byteLength !== expectedSize) return null;
          const frozen = Buffer.from(body);
          store.set(final, frozen);
          return { bytes: new Uint8Array(frozen), etag: etag(frozen), size: frozen.byteLength };
        },
        operationLedger: {
          holdNext: (kind) => { holds.push(kind); },
          waitForAdmission: (kind) => active.size > 0 && [...active.values()].some((operation) => operation.kind === kind)
            ? Promise.resolve()
            : new Promise<void>((admitted) => admissionWaiters.set(kind, [...(admissionWaiters.get(kind) ?? []), admitted])),
          active: () => [...active.values()].map(({ kind, key }) => ({ kind, key })),
          admissions: () => admissions.map(({ kind, key, state }) => ({ kind, key, state })),
          mapGeneration: (handle, generation, keys) => {
            const id = generationId(handle, generation);
            const prior = generations.get(id);
            if (prior?.closedAt) throw new Error("SYNTHETIC_GENERATION_ALREADY_CLOSED");
            generations.set(id, { handle, generation, keys: new Set(keys) });
          },
          closeGeneration: (handle, generation, nonce) => {
            const mapped = generations.get(generationId(handle, generation));
            if (!mapped || mapped.keys.size === 0) throw new Error("SYNTHETIC_GENERATION_UNKNOWN");
            if ([...active.values()].some((operation) => mapped.keys.has(operation.key))) throw new Error("SYNTHETIC_WRITER_STILL_ADMITTED");
            // Admission closure is permanent, but every challenge receives a new
            // current observation. A recovered worker must not reuse stale proof.
            mapped.closedAt ??= new Date().toISOString();
            const observedAt = new Date().toISOString();
            return { closed_at: observedAt, proof: sign("WRITERS_CLOSED", handle, generation, nonce, observedAt) };
          },
          verifyClosure: (handle, generation, nonce, closedAt, proof) => {
            const mapped = generations.get(generationId(handle, generation));
            return mapped?.closedAt !== undefined && proof === sign("WRITERS_CLOSED", handle, generation, nonce, closedAt);
          },
          completeAbsence: (handle, generation, nonce, closedAt) => {
            const mapped = generations.get(generationId(handle, generation));
            if (!mapped?.closedAt || [...mapped.keys].some((key) => store.has(key))) throw new Error("SYNTHETIC_INVENTORY_NOT_ABSENT");
            const observedAt = new Date().toISOString();
            return { observed_at: observedAt, proof: sign("COMPLETE_ABSENCE", handle, generation, nonce, closedAt, observedAt) };
          },
          verifyAbsence: (handle, generation, nonce, closedAt, observedAt, proof) => {
            const mapped = generations.get(generationId(handle, generation));
            return mapped?.closedAt !== undefined && [...mapped.keys].every((key) => !store.has(key)) && proof === sign("COMPLETE_ABSENCE", handle, generation, nonce, closedAt, observedAt);
          },
          releaseAll: () => { for (const operation of [...active.values()]) operation.release(); },
        },
      });
    });
  });
}

export type PhotosFixtureOptions = { seed?: (c: pg.Client, ids: Awaited<ReturnType<typeof kernelFixture>>["ids"], context: Readonly<{ sellerSession: string }>) => Promise<void> };

export async function photosFixture(options: PhotosFixtureOptions = {}) {
  const f = await kernelFixture();
  const buyerSession = randomUUID();
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [buyerSession, f.ids.buyer, "buyer-hash"]);
  // B5: the seller is verified by default (Google identity); the shared seed
  // leaves google_sub NULL so unverified-refusal tests can drop it back.
  await f.db.c.query('UPDATE "User" SET google_sub=$1 WHERE id=$2', [`google-${f.ids.seller}`, f.ids.seller]);
  await options.seed?.(f.db.c, f.ids, { sellerSession: f.session });
  const suffix = randomUUID().replaceAll("-", "");
  const role = `pr_${suffix}`, guard = `gu_${suffix}`, job = `pj_${suffix}`, deletion = `px_${suffix}`;
  const validators = { domain: `pd_${suffix}`, catalogue: `pc_${suffix}`, retention: `pt_${suffix}` };
  const roles = [role, guard, job, deletion, ...Object.values(validators)];
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const password = randomBytes(24).toString("hex");
  for (const r of roles) await admin.query(`CREATE ROLE "${r}" ${r === role ? `LOGIN PASSWORD '${password}'` : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  const settings = { connectionString: url.toString(), options: `-c search_path=${f.db.schema}` };
  const runtime = new PrismaClient({ adapter: new PrismaPg(settings, { schema: f.db.schema }) });
  const pool = new pg.Pool(settings);
  const s3Config = {
    endpoint: "http://127.0.0.1:1", region: "us-east-1", bucket: "photos",
    accessKeyId: "AKIDTEST", secretAccessKey: "secretsecretsecretsecretsecretsecret",
  } satisfies PresignConfig;
  const close = async () => {
    await runtime.$disconnect();
    await pool.end();
    if (store) { store.operationLedger.releaseAll(); await store.server.close(); }
    await f.db.c.query("ROLLBACK"); await f.close();
    try { for (const r of roles) { await admin.query(`DROP OWNED BY "${r}"`); await admin.query(`DROP ROLE "${r}"`); } } finally { await admin.end(); }
  };
  let store: Awaited<ReturnType<typeof startObjectStore>>;
  try {
    await f.db.c.query("BEGIN");
    for (const { tablename } of (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'', [f.db.schema])).rows) await f.db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
    await f.db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
    await f.db.c.query("COMMIT");
    await provisionValidatorOwners(f.db.c, f.db.schema, validators);
    await provisionGuardOwner(f.db.c, f.db.schema, guard);
    await provisionJobOwner(f.db.c, f.db.schema, job, guard);
    await provisionDeletionOwner(f.db.c, f.db.schema, deletion);
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command SELECT $1,cmd,'LISTING',1 FROM unnest(ARRAY['ListingPhotoPresign.v1','ListingPhotoFinalize.v1','ListingPhotosSave.v1','ListingPhotoReconcile.v1','ListingPhotoAbandon.v1','ListingClose.v1']) cmd`, [role]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),${entrySignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION listing_photo_remove_enqueue_v1(uuid,uuid[]),listing_photo_reconcile_v1(uuid,uuid,uuid,jsonb),listing_photo_pending_retire_v1(uuid,uuid,bigint,uuid) TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_authorize_object_cleanup_v2(uuid,uuid,bigint),retention_finish_pending_upload_cleanup_verified_v1(uuid,uuid,bigint) TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "Session","User","AuthToken","Variant","Printing","Card","VariantPolicy","KeepOverride","Listing","ListingPhoto","StockVersion","MutationPrincipal","MutationReceipt","Reservation","ReservationAllocation","Lot","PricePoint" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "MutationReceipt","ListingPhoto" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "Listing","StockVersion","ListingPhoto" TO "${role}"`);
    await f.db.c.query("COMMIT");
    store = await startObjectStore(s3Config);
    s3Config.endpoint = store.endpoint;
    const key = Buffer.alloc(32, 7);
    const fetchObject = async (k: string): Promise<FetchedObject | null> => {
      const res = await fetch(`${store.endpoint}/${s3Config.bucket}/${k}`);
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { bytes, etag: res.headers.get("etag") ?? "", size: bytes.byteLength };
    };
    const deleteObject = async (k: string): Promise<void> => {
      await fetch(`${store.endpoint}/${s3Config.bucket}/${k}`, { method: "DELETE" });
    };
    const promoteObject = async (source: string, final: string, expectedEtag: string, expectedSize: number) => store.promote(source, final, expectedEtag, expectedSize);
    const service = new PhotosService(runtime, { user_id: f.ids.seller, session_id: f.session }, key, s3Config, fetchObject, promoteObject, deleteObject);
    const buyerService = new PhotosService(runtime, { user_id: f.ids.buyer, session_id: buyerSession }, key, s3Config, fetchObject, promoteObject, deleteObject);
    return { ...f, runtime, runtimeConnectionString: url.toString(), pool, role, guard, job, deletion, key, service, buyerService, s3: s3Config, store,
      ports: { fetchObject, promoteObject, deleteObject }, close };
  } catch (error) { await close(); throw error; }
}

export const jpeg = (extra = 0) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(extra).fill(0x00)]);
export const png = (extra = 0) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(extra).fill(0x00)]);
export const webp = (extra = 0) => Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, ...new Array(extra).fill(0x00)]);
