# Cardalog

A shared trading card catalogue, collection and marketplace platform, with independent workspaces for **Riftbound, Pokémon, Lorcana and Magic: The Gathering**. One account, one PostgreSQL database and one application image; game-specific card metadata, facets, providers and background-job partitions are defined independently.

## Quick start — pull-only private self-hosted TCGCSV

Requirements: Docker Engine with Compose v2, and Node.js for the one-time secret generation script.

```sh
git clone https://github.com/wong-johnathan/cardalog.git
cd cardalog
node scripts/poc/setup.mjs --tcgcsv --approval-ref "your private-use permission reference"
docker compose pull
docker compose up -d --no-build --pull never --wait --wait-timeout 240
```

The default `docker-compose.yml` pulls the published `docker.io/wongjohnathanwh741/cardalog:latest` image for web, worker and both one-shot initializers. It contains **no build directives**. No source build or pnpm install is needed on your Docker host. The clone above supplies the Compose and one-time setup files only.

Only use the TCGCSV option after confirming that your private installation may store and use upstream catalogue and pricing data; supply your actual approval reference. **No API key is required.** The worker imports factual, market-listed physical singles and current USD market prices across the four requested games, subject to exact product and finish mapping. The first import runs in the background; open **http://localhost:3000/data** for game-by-game progress. Create an account at **http://localhost:3000**; verification/reset messages appear in the local [Mailpit inbox](http://localhost:8025). Missing or unmapped quotes remain unavailable, never zero. No publisher artwork or rules text is fetched.

- Optional separately approved artwork for MTG (Scryfall), Lorcana (LorcanaJSON), Pokémon (TCGdex) and Riftbound (gallery snapshot) uses a private, separate S3 cache; see [Artwork](docs/artwork.md). Each adapter is disabled by default and independent of pricing.
- Use `node scripts/poc/setup.mjs` for an empty catalogue, or `--demo-four-games` for authored synthetic data (not real cards or prices).
- `--demo` retains the original single-MTG-card smoke-test mode.
- The script only creates an absent `.env`; it never overwrites existing secrets. For an existing private PoC installation, preserve the file and follow the [mode upgrade procedure](docs/poc/README.md): stop compatible writers, preserve all secrets and volumes, set the approved provider mode, pull the published image, rerun the admin initializer to provision scoped worker capabilities, and recreate the web and worker.
- `docker compose down` preserves named data volumes. Do not append `--volumes` unless you intentionally want to erase the installation.

### Update an existing installation (no build)

Replace your existing Compose file with the new `docker-compose.yml` (or pull the repository changes). Keep the same `.env`, Compose project name and named volumes.

```sh
docker compose stop web worker
docker compose pull
docker compose up -d --no-build --pull never --wait --wait-timeout 240
```

The initializer must complete successfully before the web and worker start. The explicit pull followed by `--pull never` keeps every app process on the locally downloaded image during the upgrade. To pin a release, set optional `CARDALOG_IMAGE=docker.io/wongjohnathanwh741/cardalog:<full-commit-sha>` (or an immutable manifest digest) in `.env`, then use the same procedure. A database downgrade is not automatic; see the [backup and restore guidance](docs/poc/README.md).

**Deployment scope:** this is a private PoC, not a production internet release. New reservations and their expiry/automatic transfer lifecycle, moderation writes, and account-deletion cleanup are not enabled by this stack. The shared catalogue, collection, listing/photo, messaging/report and account preference surfaces use the existing guarded services. The bundled mail service is local-only; public deployment needs a trusted HTTPS origin, a real mail delivery design, least-privilege object storage, approved live provider data, backup and operational acceptance. See the [private deployment guide](docs/poc/README.md) for the full setup, secrets, ports, restart, and recovery instructions.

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

A game definition records its labels, slug, supported facets, and candidate providers. Candidate providers are **not clearance or credentials**. The TCGCSV adapter is available only for per-game operator-approved private use; the database stores the approval decision and the worker requires it before access. Separately opted-in artwork adapters do not alter price sources; other live sources remain unavailable. See [TCGCSV integration](docs/tcgcsv-ingestion.md), [game integration notes](docs/multi-game.md), and [artwork conditions](docs/artwork.md).

## Development and verification

Developers and CI can build from their checkout explicitly:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d --wait --wait-timeout 240
```

This override selects the local image tag `cardalog-poc-app:local`, never the published release tag. Use the same explicit pair of files for any subsequent development Compose commands.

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
