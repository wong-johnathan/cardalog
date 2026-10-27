# Transaction admission core — writer-boundary-r2 / continuation004

## Continuation006 superseding scope note

Append007 adds fixed COMPLETE admission derived from one authoritative Reservation:
complete sorted seller/buyer Users, scoped delivery, all sorted stock advisory keys,
exact absent-stock tickets, all StockVersion rows, then Listing/Reservation/FIFO Lot
memberships. OLD+NEW identities cannot retarget. Consumption must match current
accepted pinned lots and quantities; no fresh FIFO/cost rebasing. Finalizer verifies
the terminal bundle, buyer provenance, once-only stock versions and outbox. Existing
validators, cyclic receipt construction and no-write-after-seal remain mandatory.

Append008 adds an isolated `_jobs` schema and separate NOLOGIN job owner. Fixed
claim/renew/takeover APIs map exact LOGIN/service/kind/source, serialize absent
partitions, use DB-generated runs and monotonic fences, and issue exact one-use job
tuple tickets. JOB_SEALED contexts cannot subsequently enter domain order. Job-only
owner has no User/domain reads or lock grants. Worker effects derive their full
User set first, then service principal/delivery and held authoritative WorkerJob
fence BEFORE stock preparation. Every request/recovery checks actual run/fence/lease;
finalization rechecks lease. Expiry after finalization does not let a successor
overtake the held fence before COMMIT. Only cursor+accepted_count checkpoint writes
are admitted in the exact READY worker job, atomically with effects/receipt/outbox.

New public signatures are frozen in entrySignatures and jobSignatures. Former
domain implementations are closed helper APIs (guardHelperSignatures), not runtime
entry points; append008 revokes inherited old API grantees before provisioning.
Private gate binding/function/column checks include the dedicated jobs lifecycle.
Already-completed truth may receive a fresh scoped acknowledgment with zero domain
effects and unchanged stock, not a second terminal bundle (K08).

Only uniquely isolated test schemas register Complete/Confirm/AutoFixture commands
or an auto-transfer capability. Migrations register no product command or job
capability. Only auto-transfer COMPLETE is implemented; other worker/source/subject,
identity/new-User, DEAL/COST_RECONCILE/DISABLE_CLEANUP recipes stay denied. This is
not full B1/WB acceptance, production provisioning, takeover/load benchmarking or
product worker integration. Historical owner-only limitations below describe006;
the continuation006 handoff records actual new tests and remaining adequacy gaps.

Status: partial B1 foundation, NOT deployment readiness or full B1 acceptance.
Normative sources: approved writer-boundary-r2 REPORT §§4–9 and matrix; allocation
B1_CONTINUATION_004.md. Append006 follows unchanged001–005. The old proposed-design
wording in RUNTIME_BOUNDARY is historical; no new design approval is needed.

## Installation and fail-closed compatibility

Migration006 creates a separate `<application_schema>_guard` schema and enables
nondeferrable BEFORE INSERT/UPDATE/DELETE `guard_admit` on all42 application tables.
It creates no LOGIN/NOLOGIN roles, runtime grants or command-role registrations.
The empty command registry denies every runtime mutation, including an old kernel.
No migration-owner/current_user/GUC exception exists in gates. Isolated schema
invariant tests explicitly disable admission as their migrator ONLY; they are not
runtime acceptance. `seed` can construct synthetic pre-guard history using the
isolated migrator's DDL, restoring previously enabled gates in finally after the
seed transaction (PostgreSQL rejects ALTER TABLE while deferred events are pending).
Actual restricted-runtime fixtures re-enable every gate and independently assert
that no application table is missing an enabled nondeferrable gate.

Before any real writer enablement B9 must atomically provision dedicated identities,
validate exact functions/column ACLs/trigger bindings/defaults, register only reviewed
product commands, drain incompatible writers and validate startup compatibility.
No real product commands are registered yet; do not enable writers from this slice.
No removal of gates or owner-credential fallback is supported.

Migrator tooling `provisionValidatorOwners` preserves the existing narrow legacy
validator contract. `provisionGuardOwner` takes a distinct preexisting isolated
NOLOGIN/NOSUPERUSER/NOCREATEROLE/NOCREATEDB/NOBYPASSRLS/NOREPLICATION guard identity,
rejects memberships/other-schema CREATE/function ownership, re-owns private state
and fixed entry functions, closes that dedicated role's future PUBLIC EXECUTE
default, freezes actual app column privileges, and enables installed gates. Neither
routine creates roles/passwords, registers a command, grants runtime DML, or can
commit an existing caller transaction. Privilege drift aborts instead of broadening
access. Actual provisioning/cutover/restore remains B9 and is NOT executed here.

## Private data and exact API

Private relations: command, permission, context, member_user, member_stock,
member_row, effect_row, ticket. Runtime has no private schema USAGE, table access,
registry changes, owner membership or direct trigger/helper EXECUTE.

Context identity is full xid8 + backend PID + session_user; a caller UUID is not
context authority. One surviving context per transaction. Context/membership,
actual effects, AFTER-INSERT receipt freshness, tickets and phases are ordinary
transactional rows; savepoints roll them back with the corresponding acquired
locks. No domain history points to transient guard state. Cleanup/active/prepared
transaction exclusion is NOT implemented; B9 must supply bounded maintenance.

All four app APIs and all four private trigger functions are VOLATILE, SECURITY
DEFINER, fixed search_path=pg_catalog, and fully qualify app/private relations.
PUBLIC EXECUTE is revoked at creation; only exact app API signatures are eligible
for mapped-runtime grants. Private trigger functions never are public APIs.

Signatures (also exported in provision-guard-owner.ts):
- enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)
  command,actor,session,owner,variant,client_key,payload_hash,proposed_receipt;
  returns principal UUID, not transferable authority.
- prepare_write_v1() -> void
- seal_write_v1(uuid receipt) -> void
- finish_recovery_v1(uuid receipt) -> void

Private bound functions, all () -> trigger:
- admit_v1: immediate exact context/phase/command/table×DML and OLD+NEW scope;
  consumes only exact internal tickets, acquires NO domain scope locks.
- effect_v1: AFTER actual Listing/StockVersion/StockAdjustment/Outbox DML facts;
  an ON CONFLICT attempt that inserted no row cannot record an actual effect.
- fresh_receipt_v1: AFTER actual receipt INSERT, exact scope/hash/proposed UUID;
  ON CONFLICT DO NOTHING cannot manufacture freshness.
- lifecycle_v1: deferred current-state re-read at context insert/transition;
  COMMIT requires SEALED+fresh receipt or RECOVERED+historical scoped receipt and
  zero domain effects, with no remaining internal tickets.

## Closed command/operation inventory

`command` binds exact login+versioned command to a fixed recipe/revision1.
`permission` freezes recipe+table+INSERT/UPDATE/DELETE. Unknown entries deny.
No runtime SQL/table/JSON command dispatcher or caller-selectable internal mode.
The only JSON inspected by a gate is the trigger's real OLD/NEW tuple or an exact
private ticket generated inside a fixed routine; the API accepts typed scalars.

LISTING (owner-only stock/listing foundation):
- Listing INSERT: seller/variant must equal the held owner stock; new id exactly
  predeclared proposed receipt UUID. Stock parent serializes absence.
- Listing UPDATE: OLD+NEW owner/variant and row scope; id/seller/variant/condition
  cannot change. Existing rows were discovered and locked by DB prepare.
- StockVersion UPDATE: exact held key; increment exactly once from initial
  version to initial+1, never reset/retarget.
- MutationReceipt INSERT: exact context principal/command/key/hash/UUID; actual
  AFTER INSERT fact required to seal.
- Seal: actual affected Listing matches receipt resource/version and accepted
  outcome, AND held StockVersion advanced exactly once. SQL final-state validators
  still enforce owned/offered/pinned bounds and all historical constraints.
- Listing DELETE is not granted/registered; product closes retain history.

Synthetic ADJUSTMENT and OUTBOX test recipes:
- ADJUSTMENT: StockAdjustment INSERT exact proposed UUID/created_receipt_id and
  held user/actor, Outbox INSERT exact same identity/Fixture/empty payload/PENDING,
  ordinal0/attempts0, MutationReceipt INSERT exact scope; seal requires actual
  adjustment fact, matching persisted adjustment+outbox and accepted version1.
- OUTBOX: exact Fixture Outbox INSERT and receipt, accepted version1, persisted
  outbox truth. OUTBOX is currently unregistered even in runtimeFixture.
- Fixture.v1 -> ADJUSTMENT and OfferFixture.v1 -> LISTING are provisioned ONLY by
  tests in regex-checked unique `test_<uuidhex>` schemas. There is NO production
  Fixture registration. Synthetic adjustment does not claim a complete inventory
  removal/accounting algorithm or consuming-transfer evidence.

All operations on all other application tables are default DENY. No runtime write
grants for User/auth/identity/StockAdjustmentAllocation/Lot/Reservation/revisions/
allocations/Transfer/ledger/correction/photo/social/catalogue/job/deletion tables.
Supporting reads do not confer writes. Every42-table ingress remains gated even
if an unsupported table is accidentally granted DML (tested on Session).

Internal exceptions (never runtime grants or owner bypass):
- AUTH_LOCKED: exact new USER MutationPrincipal id/kind/user/service-null tuple,
  after actual enabled User/session check under User lock.
- STOCK_BOOTSTRAP: exact StockVersion INSERT(held owner,variant,version0), after
  User+delivery and all owner-recipe advisory keys, before stock/domain row locks.
  Existing version is never reset; ON CONFLICT ticket cleared even with no insert.
Tickets are private one-use relation/op/full tuple facts, consumed and cleared
inside fixed calls. Omitted finalizer rolls new zero rows/principal back too.

## Order, lifecycle and actual kernel integration

Every app entry/prepare/seal/recovery and immediate gate checks actual server
transaction_isolation, rejects anything except READ COMMITTED with0A000.
enter: closed owner recipe -> User FOR UPDATE -> fresh disabled/session auth ->
exact principal helper -> scoped principal/command/key delivery advisory lock.
Current trusted object authorize callback still runs before receipt lookup.

Matching receipt: hash match -> finish_recovery -> RECOVERED -> authorized current
projection, no stock prepare/new preview/CAS/effects. Changed hash conflicts.

New mutation: prepare -> owner/variant advisory key -> exact zero bootstrap ->
StockVersion FOR UPDATE -> ALL same owner/variant Listings sorted ID -> ALL same
owner/variant Reservations sorted ID -> ALL Lots by acquired_at,fifo_tie_id,id ->
READY. The complete coarse set is bounded to10000 rows. Immutable parent identity
and common owner/stock insertion serialization prevent scope drift/phantoms for
this recipe. All authoritative reads after waits are separate VOLATILE commands;
no cached pre-wait CTE authority. No missing earlier scope is acquired by a gate.

Actual executeGuarded uses these APIs, not the old cooperative TS acquisition.
It retains canonical typed hashing, current authorization, recovery-before-new
validation, discovery-drift rejection, trusted callback+new receipt in one Prisma
transaction, seal before success, bounded transient retries and unknown-COMMIT
primary reconciliation. Missing APIs/unknown command/unsupported plan fail closed.
Recovery project and post-seal callbacks cannot write even after re-DEFER.

Current generic kernel deliberately supports USER+OWNER only. DEAL/COMPLETE,
COST_RECONCILE, DISABLE_CLEANUP, WORKER, identity and job contexts are NOT implemented
or registered. Old helper functions in locks.ts remain preserved for isolated
ordering tests, but are no longer a runtime acquisition fallback. Same-seller
listing races serialize; full different-buyer/reverse-role/deal scopes remain
unverified until their own DB-owned recipes and positive controls exist.

## Exact rights and remaining obligations

Guard-owner column SELECT allowlist and row-lock UPDATE(id/version), principal/
zero-stock INSERT columns are executable constants in provision-guard-owner.ts.
No table-wide guard reads/DML, no retention ciphertext/key reads, no validator
role membership. Final runtimeFixture grants only app USAGE, exact four APIs plus
pure valid_cost and RC predicate; SELECT needed fixture tables; INSERT on receipt,
adjustment,outbox,listing; UPDATE stockversion,listing. No TRUNCATE/REFERENCES/
TRIGGER/CREATE/owner/replica rights. The test-only ADMIN enables/mutates fixtures;
that is not runtime evidence. Production credential configuration not tested.

Remaining B1+WB obligations: multi-user/multi-stock and all concrete dependency/
parent/ingress recipes; current guarded cyclic reservations/terminal bundles and
full K01–K10; consuming transfer ACK loss; identity/new-User/job/subject-fence
mechanisms, already-running lease takeover; complete grant/default/overload/
operator/partition/cascade/COPY/drift inventory; full original dependency/terminal
adequacy. Domain policies remain B2–B8; provisioning/startup/cleanup/load/restore
B9; exact integration I1/independent Q1. A passing owner-only slice does not waive
any original B1 acceptance or release downstream work.
