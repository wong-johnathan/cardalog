# Cardalog foundation (B0)

Bounded toolchain/transport scaffold, not a working domain application. Approved baseline and downstream ownership: /opt/data/cardalog-team/workspace/TASK_PLAN.md and contracts/B0.md. No provider calls, real auth or migration history exist yet.

## Reproduce

Use Node 26.5.1 (actual local verification runtime) and pnpm 10.34.8. No global package installation is needed:

    npm exec --yes --package=pnpm@10.34.8 -- pnpm install --frozen-lockfile
    npm exec --yes --package=pnpm@10.34.8 -- pnpm verify:local

With pnpm already available, commands are pnpm lint, pnpm typecheck, pnpm test and pnpm build. verify:local runs those four and retains each log/exit code under .verification/<timestamp>/. This is explicitly a local subset, not full acceptance.

pnpm verify uses exactly the same four commands plus probe:db, test:db, test:browser and test:load. Missing suites or infrastructure fail nonzero; no pass-with-no-tests. CI calls that same full entry point and builds the image separately. Full CI is intentionally NOT green until later domain suites and infrastructure are supplied by B1..B9/F*. No remote CI has executed. B9 owns final infrastructure/service setup, migration checks, backup/restore and actual image/web/worker parity. Browser runs require the already-provisioned Chromium via CHROMIUM_EXECUTABLE_PATH; do not install/download a browser as a workaround.

## Local modes

    pnpm dev
    pnpm build
    CARDALOG_TRUSTED_ORIGIN=http://127.0.0.1:3001 HOSTNAME=127.0.0.1 PORT=3001 node .next/standalone/server.js
    node scripts/smoke-web.mjs

The last smoke verifies starter content/noindex/no powered-by at loopback port3001; it is not browser or product acceptance. Container web uses standalone server.js with static assets. pnpm web exposes Next start for local host/container configuration. pnpm worker executes the compiled same-repo worker entry. No jobs are registered yet: it exits2 with BLOCKED, rather than pretending work was done. B4/B7/B8 implement jobs; B9 finalizes packaging. This worker file is a deliberate unavailable-mode guard, not a delivered job processor.

`CARDALOG_TRUSTED_ORIGIN` is the server-controlled security authority for authenticated browser mutations. Set it to the one exact browser-visible origin, including scheme and any nondefault port (for example `http://127.0.0.1:3001` for a direct local listener or `https://cardalog.example` for explicitly configured TLS termination). It accepts only one canonical `http` or `https` origin with no credentials, path, trailing slash, query, fragment, wildcard or comma-separated alternatives. Missing or malformed configuration fails the mutation origin check closed. `SITE_URL` remains SEO metadata and is not a security fallback. Forwarded headers and the framework Request URL scheme are never trusted to select HTTP versus HTTPS; a TLS-terminating ingress must independently preserve the configured Host and enforce that external origin.

## Disposable database

.env.example contains only synthetic local credentials. Scripts do not automatically load .env. Explicitly set TEST_DATABASE_URL to a disposable PostgreSQL database ending _test and CARDALOG_DISPOSABLE_DB=1, then pnpm probe:db. It performs a real pg-driver connection, temporary-table write/read and rollback, never uses DATABASE_URL. pg/Prisma7 client/adapter are pinned; B1 owns generated Prisma schema/client and migrations, so B0 does not generate an invented schema. createDatabasePool is lazy/server-only and does not connect on import.

compose.yaml describes local-only disposable db/web/worker with synthetic credentials, tmpfs PostgreSQL data and loopback host ports. Compose parsing does not prove an image build or running DB. This host has no reachable Docker daemon or Postgres server; the real loopback driver probe failed ECONNREFUSED. Required capability: authorized reachable Docker daemon or separately provisioned disposable PostgreSQL endpoint. No daemon/database installation or cloud workaround was attempted.

## Shared seams

src/contracts/common.ts is browser-safe: strict string USD cents, bounded unit money, cost provenance null/zero distinction, identities/conditions, UTC dates, quantity/version, query common fields, idempotency key UTF8 bounds, safe errors, receipt references and canonical validated payloads. Domain cards extend supported facets/sorts, write their exact DTOs and enforce auth/object authorization; a common sort string does not enable an unsupported sort. src/server/db.ts defines server-created actor/context and service interfaces; importing the types does not implement auth. B1 implements authoritative scoped receipts and transaction kernel. Canonicalization is NOT a substitute for strict domain validation, hashing, authentication or database idempotency.

B0 supports AC-020/041/042/043/059/060 infrastructure only; it does not establish their full acceptance. No release/publication/deployment authority is conferred. F0 takes over app layout/page UI through the serialized ancestry; frontend does not edit shared contracts, schema or root configuration.
