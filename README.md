# Cardalog

A shared trading card catalogue, collection and marketplace platform, with independent workspaces for **Riftbound, Pokémon, Lorcana and Magic: The Gathering**. One account, one PostgreSQL database and one application image; game-specific card metadata, facets, providers and background-job partitions are defined independently.

## Quick start — private self-hosted demo

Requirements: Docker Engine with Compose v2, and Node.js for the one-time secret generation script.

```sh
git clone https://github.com/wong-johnathan/cardalog.git
cd cardalog
node scripts/poc/setup.mjs --demo-four-games
docker compose up --build -d --wait --wait-timeout 240
```

Open **http://localhost:3000**. Create an account; the verification/reset messages appear in the local [Mailpit inbox](http://localhost:8025). The optional demo creates **authored, synthetic catalogues** for the four games, not real cards, artwork, or market quotes. Each workspace supports its own catalogue, set completion, collection, price movers and marketplace views. Missing prices are shown as unavailable, never zero.

- Use `node scripts/poc/setup.mjs` for an empty catalogue.
- `--demo` retains the original single-MTG-card smoke-test mode.
- The script only creates an absent `.env`; it never overwrites existing secrets. For an existing private PoC installation, preserve the file and follow the [mode upgrade procedure](docs/poc/README.md): stop compatible writers, explicitly select `POC_DEMO_CATALOGUE=four-games`, rerun the admin initializer to provision the separate worker capabilities, and recreate the web and worker.
- `docker compose down` preserves named data volumes. Do not append `--volumes` unless you intentionally want to erase the installation.

**Deployment scope:** this is a private PoC, not a production internet release. Live catalogue and price providers, new reservations and their expiry/automatic transfer lifecycle, moderation writes, and account-deletion cleanup are not enabled by this stack. The shared catalogue, collection, listing/photo, messaging/report and account preference surfaces use the existing guarded services. The bundled mail service is local-only; public deployment needs a trusted HTTPS origin, a real mail delivery design, least-privilege object storage, approved live provider data, backup and operational acceptance. See the [private deployment guide](docs/poc/README.md) for the full setup, secrets, ports, restart, and recovery instructions.

## Architecture

```
                Next.js web + API
                  |          |
        shared domain     game registry
                  |          |
             PostgreSQL    four active games
                  |
       dedicated worker partitions
                  |
             S3-compatible photo storage
```

The same application image runs the web, worker, database-role/migration initializer and object storage initializer. PostgreSQL and object storage persist independently of application containers; the migrations run before web/worker availability. A separate worker handles background ingestion rather than coupling it to web requests.

```
app/                          Next.js routes and game workspace entry points
src/games/                    Browser-safe game registry and per-game definitions
src/contracts/                Strict transport contracts
src/components/               Shared catalogue, collection, market and account UI
src/server/catalogue/         Scoped catalogue, sets, pricing and completion
src/server/inventory/         Lots, keep rules, valuation and stock mutations
src/server/listings/          Marketplace and seller listings
src/server/deals/             Reservations and transaction accounting
src/server/messages/          Participant-scoped messaging
src/server/auth/              Sessions and authentication
src/worker/                   Independent background jobs and fenced ingestion
prisma/                       Schema and migration history
tests/                        Unit, PostgreSQL, browser and load tests
```

### Game separation

The active game selector routes to `/games/riftbound`, `/games/pokemon`, `/games/lorcana`, and `/games/mtg`. Existing aggregate routes remain available; their game query controls server-side reads. Catalogue filters, sets, valuations, price movers and listing results are scoped by game, not only by client visibility. Individual records and mutations use variant IDs with their persisted printing/card association; stock and receipt rules remain shared and transactional.

The existing identity model is `Game → Card → Printing → Variant`. Card identity and provider identity are scoped by game; inventory lots, offers, reservations and prices reference variants. Grand Archive's existing persisted identity stays backward-compatible but is not an active workspace. This avoids dropping data or editing the historical migration ledger.

A game definition records its labels, slug, supported facets, and candidate providers. Candidate providers are **not clearance or credentials**. Current live ingestion deliberately remains unavailable: no production adapters have been approved, and real provider mapping, catalogue completeness and source-specific artwork/prices must be verified before use. See [game integration notes](docs/multi-game.md).

## Development and verification

The pinned toolchain in CI is Node 26.5.1 and pnpm 10.34.8. Install and verify:

```sh
npm exec --yes --package=pnpm@10.34.8 -- pnpm install --frozen-lockfile
npm exec --yes --package=pnpm@10.34.8 -- pnpm verify:local
```

Local verification runs lint, typecheck, unit tests and build. Full verification includes disposable restricted-role database checks, browser tests and the real HTTP load profile:

```sh
CARDALOG_DISPOSABLE_DB=1 pnpm verify
```

Use an authorized disposable test database only. See [test and CI parity](docs/poc/MAIN-INTEGRATION.md) for runner requirements. Deployment/publishing gates must not be bypassed.
