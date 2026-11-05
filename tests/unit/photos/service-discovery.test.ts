import { expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../../../src/server/transactions/kernel", () => ({
  executeGuarded: async (_db: unknown, definition: { discover: (tx: unknown) => Promise<unknown> }) => {
    const tx = { $queryRawUnsafe: vi.fn(async () => [{ variant_id: "00000000-0000-4000-8000-000000000003" }]) };
    await definition.discover(tx);
    await definition.discover(tx);
    return { current: { listing_id: id, version: 1, photos: [] } };
  },
}));

import { PhotosService } from "../../../src/server/photos/service";

const id = "00000000-0000-4000-8000-000000000001";

test("saved-photo discovery uses only the checked-out transaction client", async () => {
  const root = { $queryRawUnsafe: vi.fn(async () => { throw new Error("ROOT_QUERY_INSIDE_GUARDED_DISCOVERY"); }) };
  const service = new PhotosService(
    root as never, { user_id: id, session_id: id }, Buffer.alloc(32), {} as never,
    async () => null, async () => null, async () => {},
  );
  await expect(service.save(id, { expected_version: 0, photos: [], idempotency_key: "tx-discovery" }))
    .resolves.toMatchObject({ listing_id: id, version: 1 });
  expect(root.$queryRawUnsafe).not.toHaveBeenCalled();
});