import { defineConfig } from "prisma/config";

// Migration commands must supply an explicit URL; no implicit production/test fallback.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: process.env.PRISMA_DATABASE_URL ?? "" },
});
