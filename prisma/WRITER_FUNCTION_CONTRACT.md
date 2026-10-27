# Writer-boundary-r2 function installation slice — NOT a complete writer boundary

Authority: approved writer-boundary-r2 REPORT §§4–9 and matrix. This document
records implemented bytes, not a replacement design or a deployment permission.
Migration005 is a partial forward step; do not enable production writers from it.
Prior migrations001–004 remain unchanged. 42 domain models remain unchanged.

## Installed by 202610260005_writer_function_contract

- require_read_committed_v1() is VOLATILE SECURITY INVOKER, fixed
  search_path=pg_catalog, reads actual transaction_isolation and raises0A000
  unless READ COMMITTED. It is the actual kernel's first database command, on
  new and recovery transactions. Missing function fails before discovery. This
  is NOT a guard context, caller authentication or raw-DML admission boundary.
- Eight legacy trigger bodies have schema-qualified table/type references and
  fixed pg_catalog,application,pg_temp path, VOLATILE. Migration leaves them
  invoker-owned until dedicated validator provisioning completes; there are no
  intermediate runtime grants. valid_cost(bigint,CostProvenance) remains the
  exact IMMUTABLE SECURITY INVOKER predicate with fixed path, no table reads.
- PUBLIC EXECUTE revoked atomically on all ten installed functions. No runtime
  DML/schema grant, role creation, private state, registry or command recipe.

## Narrow validator owners, not application credentials

prisma/provision-validator-owners.ts exports a migrator-only API taking an
exclusively leased, connected, IDLE pg.Client, trusted schema and preexisting
roles. The caller requires DDL/GRANT/ALTER OWNER authority; never invoke from a
web/worker request. No production CLI/bootstrap execution is supplied here.

provisionValidatorOwners installs three distinct NOLOGIN, nonprivileged,
nonmember validator owners. It rejects missing roles, LOGINs, special privilege
flags, membership in either direction, schema-owner aliases, unexpected function
names/signatures/paths/volatility/PUBLIC rights and column/table ACL drift.
All changes rollback on failure. Calling inside an existing transaction rejects
without committing/rolling back the caller. Do not concurrently share the client.

Function ownership/EXECUTE inventory:

- domain owner: stable_reservation(), stable_lot(), validate_domain_final(),
  validate_lot_cost_audit(): SECURITY DEFINER, no direct runtime EXECUTE.
- catalogue owner: validate_source_identity(), validate_source_targets_final():
  SECURITY DEFINER, no direct runtime EXECUTE.
- retention owner: validate_retention_final(): SECURITY DEFINER, no direct
  runtime EXECUTE. Metadata and credential-null-test column reads only;
  encrypted_payload/key_ref and whole-table RetainedEvidence reads denied even
  to this owner. It has no membership in other owners and no DML.
- immutable_evidence(): migration-owner SECURITY INVOKER VOLATILE, no reads,
  no runtime direct EXECUTE.
- valid_cost(bigint,CostProvenance): migration-owner SECURITY INVOKER IMMUTABLE;
  exact explicit EXECUTE + schema/type USAGE needed for cost-writing runtime.
- require_read_committed_v1(): migration-owner SECURITY INVOKER VOLATILE;
  exact EXECUTE needed by kernel runtime. No data privileges.

validatorColumns is the exact executable table/column allowlist for the frozen
legacy bodies. There is no ALL TABLES read grant or UPDATE/INSERT/DELETE grant to
these owners. ALTER OWNER temporarily needs schema CREATE; that privilege is
revoked before the provisioning transaction returns. Provisioning verifies all
schema relation column privileges and refuses drift rather than silently removing
another grant. B9 still must independently verify deployed ownership/memberships,
credential isolation and cutover. Exact fixture roles are unique per installation.

## Future function defaults — PostgreSQL-specific trap

IN SCHEMA REVOKE EXECUTE default privileges does NOT subtract PostgreSQL's global
PUBLIC EXECUTE default. The real negative test caught this. Migration005 never
changes the shared installer's global defaults, which could affect other projects.
Every migration revokes created function rights in its own creation transaction.

configureDedicatedFunctionCreator validates a preexisting isolated NOLOGIN
creator: no elevated flags/memberships, no CREATE outside the specified schema,
no functions owned in another schema. It revokes global default PUBLIC EXECUTE
for THAT explicitly named role only. It is not an unconditional cluster bootstrap
and cannot take a shared admin/runtime role. Future migrations must execute as
that dedicated creator (or atomically revoke every newly created function).
B9 owns the actual deployment identity/provisioning, not a broad default change.
The fixture exercises a future function created as a separate unique creator and
proves runtime EXECUTE is denied; unknown function inventory then rejects.

## Executed proof and its limits

writer-privileges.test.ts uses actual restricted LOGIN connections, exact grants,
three isolated validator owners and a separate isolated function creator. It
positively commits User/Session/AuthToken writes, Reservation updates, audited
Lot cost correction, a PROCESSING→terminal transfer/sale/ledger/buyer-acquisition
bundle and metadata-validated auth writes with seeded retained ciphertext.
It checks helper/owner/ciphertext/view denials, temp relation shadowing, function
and column drift, default EXECUTE, transaction ownership and unsupported isolation.
Those tests deliberately isolate the validator call chain: they have NO admission
context or receipt seal. They are NOT full WB14/WB23 acceptance under final gates.

Actual kernel tests establish unsupported pre-established RU/RR/Serializable
rejection before discovery/effects and absent-function fail-closed. Existing
real lost-COMMIT/receipt/stock tests still run, but are not evidence for a new
private guard lifecycle that does not yet exist.

## Required remaining work — B1 incomplete

Private xid8/backend/session_user context and complete normalized membership;
closed role/command/table/op registry; authoritative DB discovery and complete
ordered entry locks; exact stock/principal/identity/job/subject tickets; immediate
OLD+NEW/parent gates on every writable ingress; actual entry/prepare/recover/seal
kernel integration with fresh AFTER INSERT receipt facts and omitted-finalizer
checks; savepoint correspondence; identity/job lifecycle and running fence race;
all original dependency/terminal/lock adequacy and complete WB01–24 evidence.

Installed admission registry: NONE. Protected-table admission trigger inventory:
NONE. Runtime recipe grants from this tooling: NONE. Original raw-writer
acceptance remains red. Do not equate a narrow validator owner or RC precondition
with integrity enforcement. Keep B2/I1 gated; no runtime enabling or publication.
