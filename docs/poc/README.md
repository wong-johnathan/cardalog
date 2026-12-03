# Cardalog private PoC: persistent Compose + password-only auth

This private stack derives from the verified `cardalog/poc-compose-password`
implementation. The four-game synthetic demo remains a PoC, not production/release,
full B9, B8 key-retention, provider, backup-SLA or five-game acceptance.
Do not expose this stack publicly. No Google credentials, SMTP account,
AI request, Redis or Kubernetes is needed. The default and synthetic demo
configurations never fetch real providers; opt-in private TCGCSV mode may
fetch real catalogue and USD market-price data only with operator-confirmed
permission as described below.

## Start (on a Docker-capable machine)

    node scripts/poc/setup.mjs --demo-four-games
    docker compose pull
    docker compose up -d --no-build --pull never --wait --wait-timeout 240

The default Compose file uses the public Docker Hub application image
`docker.io/wongjohnathanwh741/cardalog:latest` for the web, worker and
initializers, with no source build. Set optional `CARDALOG_IMAGE` in the
existing `.env` to a full commit-SHA tag or immutable manifest digest if a
pinned release is desired. Deployment does not need Node or pnpm inside the
host beyond the one-time setup command.

The setup command creates `.env` with unpredictable secrets, mode 0600, and
never overwrites an existing file or prints its values. Omit the flag for an
empty catalogue. The four-game option explicitly schedules authored SYNTHETIC
fixtures for MTG, Pokémon, Riftbound and Lorcana, each with a distinct job
partition, persisted checkpoint and lease/fence. Each has examples of the
supported game facets and NORMAL/FOIL finishes. The original `--demo` option
continues to schedule just the original MTG card. The four-game option retains
that card and schedules one additional MTG printing, so a fresh four-game
demo has five cards and nine variants, including two variants for each new
game example. These are not real cards, provider data/coverage, or a claim
of support for additional real-game finishes; all reference prices are
missing/null, not zero. No demo user is created.

Both options explicitly opt the web into fixture-only catalogue reads
(`SYNTHETIC:v1` with synthetic notices). Without the opt-in the worker is idle
and the public catalogue is unavailable unless TCGCSV has been explicitly
approved. No safe external deletion/key backend is configured. The demo worker uses the
existing fenced ingestion SQL and never bypasses a trigger or authenticates
as an administrator.

### Approved private TCGCSV import

Use TCGCSV only if the operator has confirmed permission for private storage
and use of its upstream catalogue/pricing data; see [provider usage guidance](https://tcgcsv.com/docs).
Record an evidence reference (for example a permission note identifier and
date, **not** the permission document, personal data, or any secret).
The setup command merely configures the operator's explicit decision;
it does not itself establish rights to the data. For a fresh installation:

    node scripts/poc/setup.mjs --tcgcsv --approval-ref "Private permission confirmed 2026-12-02"
    docker compose pull
    docker compose up -d --no-build --pull never --wait --wait-timeout 240

Supply your actual reference in place of the example. It must be a nonempty,
single-line reference, at most 400 characters, using ordinary ASCII letters,
numbers, spaces or simple punctuation (`.:;_/@()+,-`). The opt-in enables
`TCGCSV_ENABLED_GAMES=MTG,POKEMON,LORCANA,RIFTBOUND`. You may omit games from
that comma-separated list before starting the stack. Codes must be exact
uppercase, distinct, with no spaces. Mode `POC_DEMO_CATALOGUE=false` is required;
fixture and real ingestion are mutually exclusive.

Only the one-shot admin init receives the enabled-game list and approval
reference. It records per-game approval rows and the matching scoped worker
capabilities, and gives web/worker read-only approval status without access to
the private reference. Runtime environment flags cannot bypass approval.
The worker's separate fenced checkpoint per approved game allows background
ingestion without blocking application startup. Price observations are from
the provider's snapshot and exact product/finish, not an estimate for missing
prices, grades or other finishes. Import coverage is not guaranteed: ambiguous
or unsupported products/finishes may be skipped, and source downtime can delay
updates. No publisher card art, rules text or descriptions are imported by
this factual adapter.

For an existing installation, keep all existing secrets and volumes. Stop
writers, edit the existing `.env` to set `POC_DEMO_CATALOGUE=false`, the
approved `TCGCSV_ENABLED_GAMES` list and `TCGCSV_APPROVAL_REFERENCE`, pull the published image,
and rerun the one-shot admin initialization before starting web/worker:

    docker compose stop web worker
    docker compose pull
    docker compose run --rm --pull never init
    docker compose up -d --no-build --pull never --wait --wait-timeout 240

To revoke approval, remove a game from `TCGCSV_ENABLED_GAMES` (or set the list
empty), and perform the same stopped-writer admin-init procedure. The admin
disables the omitted game approvals and removes their worker capability;
if none remain, the TCGCSV entrypoint is closed to the worker. This is not a
data-erasure operation: prior rows, identities and checkpoints are retained.
Use the same procedure before resuming ingestion after new permission.

For an existing installation, **do not rerun setup or regenerate secrets**.
To upgrade the single-game demo to four, stop web/worker, change only
`POC_DEMO_CATALOGUE=four-games` in the existing `.env`, pull the published application
image, rerun the one-shot admin init, then start the services as documented
below. The existing MTG page bytes/receipt remain unchanged; the next page
can be applied after the original lease expires. Set
`POC_DEMO_CATALOGUE=false` using the same stopped-writer init procedure to
disable new demo writes and hide fixture catalogue reads. Neither mode
switch deletes existing data. A worker can continue other demo partitions
when one repeatedly fails; an exhausted partition is logged and can be
retried after correcting the problem and restarting the worker.

Open exactly `http://localhost:3000` (not the container DNS name, LAN IP or
127.0.0.1 alias). Mailpit: `http://localhost:8025`. Private S3 API:
`http://localhost:9000`; no public bucket, console or anonymous write/read.
These host ports bind loopback. PostgreSQL and SMTP have no published ports.
RustFS 1.0.7 is the stock S3-compatible service, pinned by manifest digest.
The initially investigated MinIO Docker Hub tags were unavailable; RustFS
registry manifests were verified instead. Runtime compatibility is a CI gate,
not established by a registry lookup.

Compose's one-shot init runs the forward-only migration history001–030 and the
existing owner/validator/guard provisioning. The isolated `cardalog_poc` schema
avoids the existing drift normalizer's `public`/`profile_public` collision.
No historical SQL migrations are rewritten. The restricted
web/worker roles use an admin-set per-database search_path; all current runtime
queries are schema-unqualified raw SQL. Runtime roles cannot own schema, install
DDL, edit the command registry or become the admin. The web does not receive the
admin password. Schema/migration/init failure prevents web/worker startup.

## Signup, verification, reset

Create an account through the UI. In Mailpit open “Verify your Cardalog email”,
then open `/verify-email` in Cardalog and paste the token into the form. Tokens
are only in the SMTP message, not a JSON response, URL, browser storage or log.
The UI deliberately does not put tokens in query strings/access logs.
Sign-in, sign-out, preferences, reset and verification use the existing guarded
recipes; there is no default verified user or cookie/session injection.

For reset, open `/reset-password`, submit your address, open “Reset your
Cardalog password” in Mailpit, then paste its token at
`/reset-password/confirm`. Reset revokes all sessions. Log in with the new
password. Existing Google stubs remain unchanged outside explicit
`AUTH_GOOGLE_ENABLED=false`; the PoC hides Google and both direct routes refuse.

Registration SMTP remains synchronous (3s connection/greeting, 5s socket).
Reset delivery is supervised AFTER token commit and NEVER awaited by the public
response, for existing and missing accounts alike: SMTP success, latency, timeout,
saturation or shutdown do not select response completion. This removes the SMTP
account-existence oracle, not all possible database timing signals. A process-local
supervisor permits at most four in-flight reset messages, with no queue or automatic
retry. Each has a 10s overall deadline which destroys its SMTP socket; slots remain
owned until the real transport settles. Saturated/closed supervision drops delivery,
not the committed token, and still returns the same accepted response. SIGTERM/SIGINT
abort active deliveries (bounded 1s drain); process termination can lose messages.
This is VOLATILE best-effort mail, NOT a durable outbox/delivery acknowledgement.
The registration session/account and reset token remain committed on mail failure.
The fixed diagnostics `AUTH_MAIL_DELIVERY_FAILED` and `AUTH_RESET_MAIL_UNAVAILABLE`
contain no address/token. Repair/restart Mailpit
and retry a reset request to issue a fresh reset token. Verification has no
resend recipe in this frozen schema: a lost verification delivery cannot be
reissued by this PoC. Ensure Mailpit is running before signup; do not recreate
users, reset passwords or mark users verified via SQL as a workaround. Preserve
this limitation when assessing acceptance. No external SMTP relay is supported.
The PoC global single-process budget is 30 credential mutations/minute, after
Origin+CSRF validation; it resets on process restart and is not distributed
rate limiting or a production abuse guarantee. Logout is exempt from the credential
budget so anonymous attempts cannot prevent revocation/cookie clearing; it retains
the same required Origin and CSRF checks.

## Photos and synthetic walkthrough

With the explicit demo enabled, the worker adds the SYNTHETIC card. Add a lot,
choose a keep value that permits selling, verify your email and create a listing
before uploading. Asking price is user input, not provider market data.
Browser PUT capabilities use `OBJECT_STORAGE_PUBLIC_ENDPOINT`; authenticated
server GET/HEAD/DELETE/conditional COPY use `http://storage:9000`. Never replace
one with the other or rewrite a signed URL host. CORS permits the exact browser
origin, PUT/GET/HEAD and Content-Type, and exposes ETag. Final bytes are copied to
a server-owned immutable key. A staging PUT can still be replayed until its
capability expires; this is NOT proof of external writer closure. Physical
cleanup, journal and key expiry guarantees remain UNAVAILABLE.
Owner-authorized pending-upload reconciliation observes the staging object, not
the persisted final destination. `PRESENT_UNVERIFIED` means bytes were observed,
not that MIME/size/finalize validation passed. Missing staging stays `MISSING`
even if a final object exists; probe failure stays `UNKNOWN`, and no requested
probe stays `UNOBSERVED`. Reconciliation creates no mutation receipt and refreshes
the authorized projection after probing so finalize/abandon races do not revive
a pending row. Storage keys and upload capabilities are not returned by it.
This single-bucket PoC uses generated S3 administrator keys in the app, not a
production least-privilege S3 IAM deployment. Database credentials ARE separate
restricted logins. Do not reuse this storage instance for anything else.

## Status, restart, persistence, init rerun

    docker compose ps --all
    docker compose logs --tail 100 web worker init storage-init
    docker compose restart web worker
    docker compose up -d --no-build --pull never --no-deps --force-recreate web worker
    docker compose down
    docker compose pull
    docker compose up -d --no-build --pull never --wait --wait-timeout 240

Do NOT add `-v` to ordinary down. Named postgres-data/photos-data/mail-data
volumes and the same `.env` preserve identities, password hashes, sessions,
preview keys, receipts and objects. Back up `.env` privately. Never regenerate
it on restart. Compose project names scope volumes: changing the project name
selects different volumes, not the original data. Losing secrets is not repaired
by rerunning setup. Never rotate PostgreSQL passwords by editing `.env` alone.

To upgrade to a new published image without a build, replace the Compose file
if needed, keep the original project name and `.env`, then stop the writers
before pulling and recreating:

    docker compose stop web worker
    docker compose pull
    docker compose up -d --no-build --pull never --wait --wait-timeout 240

The stopped writers do not resume until the image-matched initializers have
succeeded. Docker Compose recreates an initializer when its image or
configuration changes; if approval/config changes require a deliberate rerun,
use the procedure below. A failed migration or initializer is not authority to
bypass dependencies. A prior image may not support a migrated forward-only
database; use reviewed rollback or restore procedures rather than assuming
changing a tag reverses schema changes.

To rerun admin initialization deliberately, stop compatible writers first
and ensure the desired app image is already pulled:

    docker compose stop web worker
    docker compose run --rm --pull never init
    docker compose up -d --no-build --pull never --wait --wait-timeout 240

Rerun validates existing roles/command mappings, never resets passwords/seeds,
and reuses the 30-entry Prisma ledger. It temporarily closes ONLY the three
known web photo-entry grants and survivor-owned message acknowledgement to satisfy
the existing deletion-owner installer's closed-EXECUTE precondition, verifies
ownership/body/ACL contracts, then restores
the exact intended entry grants. Unknown grants fail closed, not silently fixed.
Never run admin init concurrently with operator changes or live writers. A
partial failed provisioning is NOT service readiness; keep writers stopped and
resolve the named error. Do not loosen owner/trigger/privilege checks.

## Optional Synology HTTPS reverse proxy

Use a certificate trusted by your browser, e.g. `https://cardalog.example.test`.
Set `CARDALOG_TRUSTED_ORIGIN` to that EXACT public origin (no trailing slash) and
set `OBJECT_STORAGE_PUBLIC_ENDPOINT` to a separately reachable HTTPS S3 endpoint,
e.g. `https://cardalog-objects.example.test`. Configure the reverse proxy to
preserve Host and the full S3 path/query without signature rewriting. Recreate
storage-init/web after updating CORS/origin. Internal S3 remains
`http://storage:9000`. Do not point browser uploads at Docker DNS or use
localhost from inside the container. Loopback binds assume proxy on the same
host; network exposure/firewall changes require separate operator authority.

Session cookies remain HttpOnly, SameSite=Lax and Secure. Modern Chromium's
localhost secure-context exception is used for the HTTP PoC; use the documented
localhost address. LAN HTTP is not supported. Never globally remove Secure or
trust arbitrary X-Forwarded-Host/Proto. Auth, inventory mutations and listings use
the accepted exact configured origin plus received Host check, not the internal
Next request URL's origin. Missing/invalid trusted-origin configuration fails
closed for inventory writes; preserve the browser-facing Host through the proxy.
Other existing app surfaces may have additional
HTTPS integration gaps; this PoC is not full reverse-proxy acceptance.

## Backup and explicit wipe

Stop web/worker before making a consistent paired DB/object snapshot. Export
PostgreSQL with `pg_dump` as admin from the db container to a protected file;
back up the named photos-data volume using your Docker host's approved volume
backup mechanism. Back up `.env` and Mailpit privately. Restore into a NEW sealed
isolated project before considering reuse. Do not publish dump/object archives.
These are operator basics, not measured RPO/RTO, 30-day backup retention,
restore suppression or irreversible key expiry guarantees. B8/B9 remain open.

DESTRUCTIVE explicit wipe of this PoC's data only:

    docker compose down --volumes

This deletes the project’s named volumes. Do not use it for ordinary cleanup.
Do not delete `.env` unless deliberately abandoning that installation.

## Hosted smoke / evidence

The non-publishing `.github/workflows/poc-compose.yml` is called by verification
on pull requests and main/PoC-branch pushes (or explicit workflow_dispatch).
It explicitly uses `docker-compose.build.yml` alongside the pull-only base to build and test the candidate checkout, not a previously published image. It builds the real image and stack,
uses Chromium UI signup/login and actual SMTP/DB/private stock S3 APIs, checks
four-game worker persisted state and game-scoped catalogue API reads, replays staging PUT without corrupting final bytes, and
checks two saved objects/account across recreation and down/up WITHOUT -v.
It has contents:read only, a timeout, no registry push/PR/merge/deployment action.
Its unique disposable project is always removed WITH volumes at job end; that
exception is only for its synthetic test installation. Sanitized Compose
execution records are artifacts; .env, tokens, message bodies and browser traces
are not uploaded. `.github/workflows/verify.yml` also runs separate quality,
unit/coverage, PostgreSQL, browser, build, image and load gates. None can be
skipped/failed to authorize its main-only registry publisher. The unimplemented
B9 load suite still fails closed; PoC smoke success is not release CI.
See [MAIN-INTEGRATION.md](MAIN-INTEGRATION.md) for ownership, parity and the
guarded Docker Hub publication/merge prerequisites. No developer push, merge,
registry login or deployment is implied by this configuration.

The browser journey uses the real route verbs (in particular KEEP is PUT,
not POST); a unit invocation-contract check compares its calls with Next route
exports so direct-handler tests cannot conceal a dispatch mismatch. Empty,
non-JSON, malformed envelopes and unsuccessful JSON responses still fail smoke.
API failure diagnostics contain only a known method, normalized route path and
HTTP status, never raw bodies, server error codes, IDs, cookies or signed URLs.
This harness check is not authenticated storage/persistence acceptance.

On an authorized disposable Docker test host only (no existing .env):

    node scripts/poc/setup.mjs --demo-four-games
    COMPOSE_PROJECT_NAME=cardalog-poc-smoke-manual POC_SMOKE_DISPOSABLE=1 node scripts/poc/smoke.mjs

Standalone Compose can be selected with POC_COMPOSE_BIN=/absolute/docker-compose.
Developers can build locally with `docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d --wait --wait-timeout 240`. Use the same pair of files for all development commands. Never add the build override for a pull-only install.

Local developer checks: `node scripts/poc/local-db.mjs`, `pnpm test`, `pnpm lint`,
`pnpm typecheck`, `pnpm build`. A Compose config render is NOT runtime execution.
The implementation host has no usable Docker daemon; Docker/image/full-stack
runtime acceptance remains NOT TESTED locally and pending exact-SHA hosted CI
plus independent verification. No publication authority belongs to the author.

The disposable local DB probe uses the real admin deployment provisioner and
restricted web/worker logins across all 28 migrations. In addition to guarded
auth and worker/idempotence checks, it exercises internal-URL inventory ADD,
KEEP and listing CREATE using a real registered/verified session and synthetic
worker catalogue. It checks persisted stock/receipts and rejects foreign Origin,
Host, cross-site, anonymous and raw unguarded writes. It grants no fixture
privileges. This direct-handler proof is NOT built browser, private object
storage, SMTP or restart-persistence acceptance; the hosted journey retains all
those gates.


### Shared accounts, messages and reports

The private Compose web role uses the existing guarded message, trust and
report recipes for authenticated sessions and participant-scoped conversations.
Operator report detail is restricted to an already-authorized operator;
startup does not assign operator status to any account. Moderation actions
remain disabled because disable-cleanup worker support is not provisioned.
Reservation/transfer execution is also intentionally not enabled: the due-transfer
and disable-cleanup workers are required to safely release held stock and settle
pending transactions. Completed-reservation reviews require an existing completed
transaction; no fake completion is generated. Owner and consented profile/inventory
exports omit private finance and history. Existing
detached conversation records remain read-only except for a survivor's guarded
read acknowledgement. Account deletion initiation and external deletion,
retention and key-worker authority are not provisioned by this PoC.
