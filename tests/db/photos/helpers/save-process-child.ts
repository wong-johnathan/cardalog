import { Buffer } from "node:buffer";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../../src/server/generated/prisma/client";
import { PhotosService } from "../../../../src/server/photos/service";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING_${name}`);
  return value;
};

const connectionString = required("CHILD_DB");
const schema = required("CHILD_SCHEMA");
const listing = required("CHILD_LISTING");
const seller = required("CHILD_SELLER");
const session = required("CHILD_SESSION");
const client = new PrismaClient({ adapter: new PrismaPg({ connectionString, options: `-c search_path=${schema}` }, { schema }) });
const service = new PhotosService(
  client,
  { user_id: seller, session_id: session },
  Buffer.alloc(32, 7),
  { endpoint: "http://127.0.0.1:1", region: "us-east-1", bucket: "unused", accessKeyId: "unused", secretAccessKey: "unused" },
  async () => null,
  async () => null,
  async () => {},
);

await service.save(listing, { expected_version: 0, photos: [], idempotency_key: required("CHILD_KEY") });
process.stdout.write("COMMITTED\n");
setInterval(() => {}, 1_000);
