import { expect, test, vi } from "vitest";
import { PhotosService, type ObjectProbe } from "../../../src/server/photos/service";

vi.mock("server-only", () => ({}));

const owner = "10000000-0000-4000-8000-000000000001";
const listing = "10000000-0000-4000-8000-000000000002";
const photo = "10000000-0000-4000-8000-000000000003";
const session = "10000000-0000-4000-8000-000000000004";
const staging = `${owner}/${listing}/staging/${photo}`;
const final = `${owner}/${listing}/final/${photo}`;
const input = { listing_id: listing, photo_ids: [photo], mutation: null, probe_photo_id: photo };

// Explicit controlled DB dependency; real PG ownership/receipt/race tests live
// in tests/db/photos/reconcile-staging.test.ts. Presence is always key-sensitive.
function fixture(objects: Set<string>, mode: "normal" | "unknown" | "throw" = "normal", scoped = true) {
  const projection = {
    listing_id: listing, version: 0, status: "ACTIVE", photos: [],
    pending: [{ photo_id: photo, position: 0, label: "", expires_at: null, state: "ACTIVE", bytes: "UNOBSERVED" }],
    selected: [{ photo_id: photo, state: "PENDING" }], capacity: { limit: 15, occupied: 1, available: 14 }, mutation: null,
  };
  let authorized = true;
  const tx = {
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async (sql: string) => {
      if (sql.includes("SELECT s.id")) return authorized ? [{ id: session }] : [];
      if (sql.includes("listing_photo_reconcile_v1")) return [{ value: projection }];
      if (sql.includes('JOIN "Listing"')) return scoped ? [{ id: photo, listing_id: listing, object_key: final }] : [];
      throw new Error("UNEXPECTED_QUERY");
    },
  };
  const db = { $transaction: async (run: (transaction: typeof tx) => Promise<unknown>) => run(tx) };
  const probe = vi.fn<ObjectProbe>(async (key) => {
    if (mode === "throw") throw new Error("synthetic transport failure");
    return mode === "unknown" ? "UNKNOWN" : objects.has(key) ? "PRESENT_UNVERIFIED" : "MISSING";
  });
  const service = new PhotosService(
    db as unknown as ConstructorParameters<typeof PhotosService>[0],
    { user_id: owner, session_id: session }, Buffer.alloc(32, 1),
    { endpoint: "http://storage.test", bucket: "synthetic", region: "us-east-1", accessKeyId: "synthetic", secretAccessKey: "synthetic" },
    async () => null, async () => null, async () => {}, probe,
  );
  return { service, probe, revoke: () => { authorized = false; } };
}

test.each([
  { objects: [staging], expected: "PRESENT_UNVERIFIED" },
  { objects: [final], expected: "MISSING" },
  { objects: [], expected: "MISSING" },
])("pending observation uses scoped staging only: $expected ($objects)", async ({ objects, expected }) => {
  const f = fixture(new Set(objects));
  const result = await f.service.reconcile(input);
  expect(f.probe.mock.calls).toEqual([[staging]]);
  expect(result.pending[0]?.bytes).toBe(expected);
  expect(result.photos).toEqual([]);
});

test.each(["unknown", "throw"] as const)("%s preserves UNKNOWN", async (mode) => {
  const f = fixture(new Set([staging]), mode);
  expect((await f.service.reconcile(input)).pending[0]?.bytes).toBe("UNKNOWN");
  expect(f.probe.mock.calls).toEqual([[staging]]);
});

test("no explicit probe leaves bytes UNOBSERVED", async () => {
  const f = fixture(new Set([staging]));
  expect((await f.service.reconcile({ ...input, probe_photo_id: null })).pending[0]?.bytes).toBe("UNOBSERVED");
  expect(f.probe).not.toHaveBeenCalled();
});

test("no scoped pending row means no derived-key probe", async () => {
  const f = fixture(new Set([staging]), "normal", false);
  await f.service.reconcile(input);
  expect(f.probe).not.toHaveBeenCalled();
});

test("authorization failure prevents probe", async () => {
  const f = fixture(new Set([staging]));
  f.revoke();
  await expect(f.service.reconcile(input)).rejects.toThrow("FORBIDDEN");
  expect(f.probe).not.toHaveBeenCalled();
});
