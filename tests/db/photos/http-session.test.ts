import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { ListingsService } from "../../../src/server/listings/service";
import { hashOpaqueToken } from "../../../src/server/auth/token";
import { handlePhotosRequest } from "../../../src/server/photos/http";
import { handlePhotoRead } from "../../../src/server/photos/read";
import { getRuntime, photoReadRoute, photosRoute, resolvePhotosActor } from "../../../src/server/photos/runtime";
import { jpeg, photosFixture, png } from "./fixture";

vi.mock("server-only", () => ({}));

const headers = (cookie?: string) => ({
  "content-type": "application/json",
  origin: "https://cardalog.test",
  "sec-fetch-site": "same-origin",
  ...(cookie ? { cookie: `cardalog_test=${cookie}` } : {}),
});

async function json(response: Response) {
  return response.json() as Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code: string } }>;
}

test("real photo HTTP handlers enforce sessions, opaque transport, mixed finalize/save/reload and private reads", async () => {
  const f = await photosFixture();
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  try {
    const resolve = async (request: Request) => {
      const token = /cardalog_test=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      if (!token) return null;
      const actor = token === "seller" ? { user_id: f.ids.seller, session_id: f.session }
        : token === "buyer" ? (await f.db.c.query<{ user_id: string; session_id: string }>(
          'SELECT user_id,id session_id FROM "Session" WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()', [f.ids.buyer])).rows[0]
          : undefined;
      if (!actor) return null;
      const valid = (await f.db.c.query('SELECT 1 FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', [actor.session_id, actor.user_id])).rowCount === 1;
      return valid ? (actor.user_id === f.ids.seller ? f.service : f.buyerService) : null;
    };
    const request = (path: string, body: unknown, cookie?: string, method = "POST") => new Request(`https://cardalog.test${path}`, {
      method, headers: headers(cookie), body: JSON.stringify(body),
    });

    const denied = await handlePhotosRequest(request("/api/photos/presign", {}, undefined), "PRESIGN", { resolve });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("cache-control")).toBe("private, no-store");
    expect(denied.headers.get("vary")).toBe("Cookie");

    const firstPreResponse = await handlePhotosRequest(request("/api/photos/presign", {
      listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "saved", idempotency_key: randomUUID(),
    }, "seller"), "PRESIGN", { resolve });
    expect(firstPreResponse.status).toBe(200);
    const firstPre = (await json(firstPreResponse)).data!;
    await fetch(String(firstPre.upload_url), { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(jpeg(8)) });
    const firstDone = await handlePhotosRequest(request("/api/photos/finalize", {
      listing_id: f.ids.listing, finalize_token: firstPre.finalize_token, idempotency_key: randomUUID(),
    }, "seller"), "FINALIZE", { resolve });
    expect(firstDone.status).toBe(200);

    const secondPreResponse = await handlePhotosRequest(request("/api/photos/presign", {
      listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(9).byteLength, label: "new", idempotency_key: randomUUID(),
    }, "seller"), "PRESIGN", { resolve });
    const secondPre = (await json(secondPreResponse)).data!;
    await fetch(String(secondPre.upload_url), { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(jpeg(9)) });
    const secondDone = await handlePhotosRequest(request("/api/photos/finalize", {
      listing_id: f.ids.listing, finalize_token: secondPre.finalize_token, idempotency_key: randomUUID(),
    }, "seller"), "FINALIZE", { resolve });
    expect(secondDone.status).toBe(200);

    const saveResponse = await handlePhotosRequest(request(`/api/listings/${f.ids.listing}/photos`, {
      expected_version: 0,
      photos: [
        { photo_id: secondPre.photo_id, label: "new-first" },
        { photo_id: firstPre.photo_id, label: "saved-second" },
      ],
      idempotency_key: randomUUID(),
    }, "seller", "PATCH"), "SAVE", { resolve });
    expect(saveResponse.status).toBe(200);
    const savedPayload = await json(saveResponse);
    expect(savedPayload.data).toMatchObject({ version: 1, photos: [
      { photo_id: secondPre.photo_id, position: 0, label: "new-first" },
      { photo_id: firstPre.photo_id, position: 1, label: "saved-second" },
    ] });
    const serialized = JSON.stringify(savedPayload);
    for (const secret of ["object_key", "upload_token", "etag", "bucket", "fixture-final-"]) expect(serialized).not.toContain(secret);

    const photoId = String(secondPre.photo_id);
    const readDeps = {
      resolve: async (readRequest: Request, id: string) => {
        const owner = readRequest.headers.get("cookie")?.includes("seller") ?? false;
        const [row] = (await f.db.c.query<{ key: string; public: boolean }>(
          `SELECT p.object_key key,(l.status='ACTIVE') public FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id WHERE p.id=$1 AND p.finalized_at IS NOT NULL`, [id])).rows;
        return row ? { ...row, owner } : null;
      },
      fetch: async (key: string) => new Uint8Array(f.store.bytes(key) ?? []),
    };
    const publicRead = await handlePhotoRead(new Request(`https://cardalog.test/api/photos/${photoId}`), photoId, readDeps);
    expect(publicRead.status).toBe(200);
    expect(publicRead.headers.get("cache-control")).toBe("public, max-age=300");
    expect(publicRead.headers.get("vary")).toBeNull();

    await new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key)
      .close({ listing_id: f.ids.listing, expected_version: 1, idempotency_key: randomUUID() });
    const neutral = await handlePhotoRead(new Request(`https://cardalog.test/api/photos/${photoId}`), photoId, readDeps);
    expect(neutral.status).toBe(404);
    expect(neutral.headers.get("vary")).toBe("Cookie");
    const ownerRead = await handlePhotoRead(new Request(`https://cardalog.test/api/photos/${photoId}`, { headers: { cookie: "cardalog_test=seller" } }), photoId, readDeps);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.headers.get("cache-control")).toBe("private, no-store");
    expect(ownerRead.headers.get("vary")).toBe("Cookie");
    expect(logs.every((spy) => spy.mock.calls.length === 0)).toBe(true);
  } finally {
    for (const spy of logs) spy.mockRestore();
    await f.close();
  }
}, 30000);

test("production photo routes resolve hashed opaque sessions and reload persisted mixed order", async () => {
  const f = await photosFixture();
  const token = `opaque-${randomUUID()}`;
  const prior = Object.fromEntries(["DATABASE_URL", "LISTINGS_PREVIEW_KEY", "OBJECT_STORAGE_ENDPOINT", "OBJECT_STORAGE_REGION", "OBJECT_STORAGE_BUCKET", "OBJECT_STORAGE_ACCESS_KEY_ID", "OBJECT_STORAGE_SECRET_ACCESS_KEY"].map((key) => [key, process.env[key]]));
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  let runtimeDb: ReturnType<typeof getRuntime>["db"] | undefined;
  try {
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Session" SET token_hash=$1 WHERE id=$2', [hashOpaqueToken(token), f.session]);
    const buyerToken=`buyer-${randomUUID()}`;
    await f.db.c.query('UPDATE "Session" SET token_hash=$1 WHERE user_id=$2', [hashOpaqueToken(buyerToken), f.ids.buyer]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    const runtimeUrl=new URL(f.runtimeConnectionString);runtimeUrl.searchParams.set("options",`-c search_path=${f.db.schema}`);
    Object.assign(process.env, {
      DATABASE_URL: runtimeUrl.toString(),
      LISTINGS_PREVIEW_KEY: f.key.toString("hex"),
      OBJECT_STORAGE_ENDPOINT: f.s3.endpoint,
      OBJECT_STORAGE_REGION: f.s3.region,
      OBJECT_STORAGE_BUCKET: f.s3.bucket,
      OBJECT_STORAGE_ACCESS_KEY_ID: f.s3.accessKeyId,
      OBJECT_STORAGE_SECRET_ACCESS_KEY: f.s3.secretAccessKey,
    });
    runtimeDb=getRuntime().db;
    const cookie = `cardalog_session=${encodeURIComponent(token)}`;
    const buyerCookie = `cardalog_session=${encodeURIComponent(buyerToken)}`;
    expect(await resolvePhotosActor(runtimeDb,new Request("https://cardalog.test",{headers:{cookie}}))).toEqual({session_id:f.session,user_id:f.ids.seller});
    const request = (path:string,body:unknown,authenticated=true,method="POST") => new Request(`https://cardalog.test${path}`, {
      method, headers: { "content-type":"application/json", origin:"https://cardalog.test", "sec-fetch-site":"same-origin", ...(authenticated ? { cookie } : {}) }, body:JSON.stringify(body),
    });
    expect((await photosRoute(request("/api/photos/presign", {}, false), "PRESIGN")).status).toBe(401);
    const denied:Response[]=[];
    denied.push(await photosRoute(new Request("https://cardalog.test/api/photos/presign",{method:"POST",headers:{"content-type":"application/json",origin:"https://evil.test","sec-fetch-site":"cross-site",cookie},body:"{}"}),"PRESIGN"));
    denied.push(await photosRoute(request("/api/photos/presign",{unknown:true}),"PRESIGN"));
    denied.push(await photosRoute(new Request(`https://cardalog.test/api/listings/${f.ids.listing}/photos`,{method:"PATCH",headers:{"content-type":"application/json",origin:"https://cardalog.test","sec-fetch-site":"same-origin",cookie:buyerCookie},body:JSON.stringify({expected_version:0,photos:[],idempotency_key:randomUUID()})}),"SAVE"));
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"Session\" SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    denied.push(await photosRoute(request("/api/photos/presign",{}),"PRESIGN"));
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"Session\" SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1",[f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1',[f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    denied.push(await photosRoute(request("/api/photos/presign",{}),"PRESIGN"));
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=NULL,google_sub=NULL WHERE id=$1',[f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    denied.push(await photosRoute(request("/api/photos/presign",{listing_id:f.ids.listing,content_type:"image/jpeg",size_bytes:jpeg(5).byteLength,label:"denied",idempotency_key:randomUUID()}),"PRESIGN"));
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET google_sub=$1 WHERE id=$2',[`google-${f.ids.seller}`,f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    expect(denied.map(response=>response.status)).toEqual([403,422,404,401,401,403]);
    for(const response of denied){expect(response.headers.get("cache-control")).toBe("private, no-store");expect(response.headers.get("vary")).toBe("Cookie");}
    const uploaded:{photo_id:string;finalize_token:string}[]=[];
    for(const label of ["saved","new"]) {
      const response=await photosRoute(request("/api/photos/presign",{listing_id:f.ids.listing,content_type:"image/jpeg",size_bytes:jpeg(5).byteLength,label,idempotency_key:randomUUID()}),"PRESIGN");
      const payload=await json(response);
      expect(response.status,JSON.stringify(payload)).toBe(200);
      const data=payload.data!;
      expect((await fetch(String(data.upload_url),{method:"PUT",headers:{"content-type":"image/jpeg"},body:Buffer.from(jpeg(5))})).status).toBe(200);
      expect((await photosRoute(request("/api/photos/finalize",{listing_id:f.ids.listing,finalize_token:data.finalize_token,idempotency_key:randomUUID()}),"FINALIZE")).status).toBe(200);
      uploaded.push({photo_id:String(data.photo_id),finalize_token:String(data.finalize_token)});
    }
    const saved=await photosRoute(request(`/api/listings/${f.ids.listing}/photos`,{expected_version:0,photos:[{photo_id:uploaded[1]!.photo_id,label:"new-first"},{photo_id:uploaded[0]!.photo_id,label:"saved-second"}],idempotency_key:randomUUID()},true,"PATCH"),"SAVE");
    expect(saved.status).toBe(200);
    expect((await json(saved)).data).toMatchObject({photos:[{photo_id:uploaded[1]!.photo_id,position:0,label:"new-first"},{photo_id:uploaded[0]!.photo_id,position:1,label:"saved-second"}]});
    const fresh=(await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1 AND finalized_at IS NOT NULL ORDER BY position',[f.ids.listing])).rows;
    expect(fresh).toEqual([{id:uploaded[1]!.photo_id,position:0,label:"new-first"},{id:uploaded[0]!.photo_id,position:1,label:"saved-second"}]);
    expect((await new ListingsService(runtimeDb,{user_id:f.ids.seller,session_id:f.session},f.key).readPublic(f.ids.listing)).photos)
      .toEqual([{photo_id:uploaded[1]!.photo_id,image_url:`/api/photos/${uploaded[1]!.photo_id}`,position:0,label:"new-first"},{photo_id:uploaded[0]!.photo_id,image_url:`/api/photos/${uploaded[0]!.photo_id}`,position:1,label:"saved-second"}]);
    for(const failure of [{bytes:png(5),code:"PHOTO_MIME"},{bytes:null,code:"UPLOAD_MISSING"}] as const){
      const preResponse=await photosRoute(request("/api/photos/presign",{listing_id:f.ids.listing,content_type:"image/jpeg",size_bytes:(failure.bytes??jpeg(5)).byteLength,label:"failure",idempotency_key:randomUUID()}),"PRESIGN");
      const pre=(await json(preResponse)).data!;
      if(failure.bytes)expect((await fetch(String(pre.upload_url),{method:"PUT",headers:{"content-type":"image/jpeg"},body:Buffer.from(failure.bytes)})).status).toBe(200);
      const failed=await photosRoute(request("/api/photos/finalize",{listing_id:f.ids.listing,finalize_token:pre.finalize_token,idempotency_key:randomUUID()}),"FINALIZE");
      expect(failed.status).toBe(409);expect((await json(failed)).error?.code).toBe(failure.code);
      expect(failed.headers.get("cache-control")).toBe("private, no-store");expect(failed.headers.get("vary")).toBe("Cookie");
    }
    const publicRead=await photoReadRoute(new Request(`https://cardalog.test/api/photos/${uploaded[1]!.photo_id}`),uploaded[1]!.photo_id);
    expect(publicRead.status).toBe(200);expect(publicRead.headers.get("vary")).toBeNull();
    await new ListingsService(f.runtime,{user_id:f.ids.seller,session_id:f.session},f.key).close({listing_id:f.ids.listing,expected_version:1,idempotency_key:randomUUID()});
    const ownerRead=await photoReadRoute(new Request(`https://cardalog.test/api/photos/${uploaded[1]!.photo_id}`,{headers:{cookie}}),uploaded[1]!.photo_id);
    expect(ownerRead.status).toBe(200);expect(ownerRead.headers.get("vary")).toBe("Cookie");
    expect(logs.every((spy)=>spy.mock.calls.length===0)).toBe(true);
  } finally {
    await runtimeDb?.$disconnect().catch(()=>{});
    for(const [key,value] of Object.entries(prior)) { if(value===undefined) delete process.env[key]; else process.env[key]=value; }
    for(const spy of logs) spy.mockRestore();
    await f.close();
  }
},30000);
