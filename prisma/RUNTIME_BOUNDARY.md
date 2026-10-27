# B1 runtime writer boundary — approved r2, scoped foundations, NOT COMPLETE

Current authority: writer-boundary-r2 REPORT sections4–9 and ACCEPTANCE_MATRIX,
approved by Johnathan's “Approve writer” and allocated in B1_CONTINUATION_003.
The decision request below is preserved historical continuation002 evidence,
not a request to reapprove the already-approved amendment.

Current continuation007 follows the explicit allocation in B1_CONTINUATION_007.
Migrations006–012 install private admission context, immediate gates, exact
tickets, fresh receipts/sealing, fixed owner/COMPLETE and held worker/subject
fences, plus the registration foundation below. The historical raw-writer failure
below is preserved evidence, not the current tested result. Production command
registries and capabilities remain EMPTY after migrations. This is not B1/full
product acceptance; see the current external handoff and exact-SHA results.

Registration foundation (B2 supplies actual credential policy, not this SQL):
  enter_registration_v1(cmd,new UUID,canonical email,opaque Google subject,
    provider,password hash,declared Session UUID,declared AuthToken UUID,
    delivery key,canonical request hash,proposed receipt UUID)
  -> AUTH_LOCKED for that exact newly inserted enabled/nonoperator User.
  prepare_registration_v1() -> READY; only the exact subject/IDs and private
  UserProfile/ShareSetting/PreferredGame defaults are writable.
  seal_registration_v1(fresh receipt UUID) -> SEALED and final constraints.
All OLD+NEW email/Google/UUID identity advisory keys are sorted/deduplicated in
one private pre-User helper. Occupied identities/UUIDs raise a generic conflict;
registration replay is not an authenticated login or receipt recovery path.
Existing identity updates/linking/erasure remain denied until separately owned,
registered and tested. No general NEW_IDENTITY or READY constructor is exposed.

Subject foundation (B8 supplies projection/purge/retention finalization):
  Exact LOGIN+subject mapping, fixed deletion.v1 service only. Disabled User lock
  precedes principal/delivery and absent DeletionRecord default-tuple bootstrap.
  enter_subject_init_v1 -> prepare_subject_v1 -> fresh DISABLED receipt ->
  seal_subject_v1. This does not set effective_deleted_at or purge_at.
  claim_subject_v1/renew_subject_v1/takeover_subject_v1 operate ONLY on an existing
  fence in a separate JOB lifecycle; absence requires User-first initialization.
  enter_subject_effect_v1 locks the disabled User and then persisted subject
  run/fence/phase/lease, held through commit. The closed checkpoint foundation
  proves cursor+receipt atomicity; it is not a B8 projection recipe. Its synthetic
  recipe advances attempts once (bounded by the existing schema), binding cursor
  to the proposed receipt UUID; production checkpoint/retry semantics remain B8.
  finish_subject_recovery_v1 AND common finish_recovery_v1 recheck current subject
  capability/lease before read-only recovery. No stock/financial/retained-data
  scope is admitted. Job owners have no User or retained-ciphertext read rights.

Provisioning aborts on private-helper nonowner EXECUTE drift. Aborting a
provisioning transaction DOES NOT revoke an already committed bad grant; an
authorized operator must explicitly repair drift before restarting. Normal roles
cannot execute private helpers, and NULL/unknown lease actions fail closed even
in deliberately drifted adversarial fixtures.

The approved transaction implementation uses Prisma interactive transactions at READ COMMITTED. `executeGuarded` and its server-defined callbacks directly issue SQL with the runtime connection's role. The callback is trusted server code, not a SQL access-control boundary.

## Historical continuation002 disposable PostgreSQL evidence

`tests/db/transactions/runtime-role.test.ts` creates a unique disposable LOGIN role with NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOINHERIT, NOREPLICATION and NOBYPASSRLS. It owns no application schema/table/function. Role and password exist only for the synthetic test cluster and are removed after the test; no production provisioner is supplied here.

The candidate role can execute two concurrent legitimate `executeGuarded` fixture mutations. It is denied schema DDL, trigger disabling, replica-mode constraint bypass, assuming the owner role, TRUNCATE and direct retained-ciphertext reads. These are positive least-privilege observations, NOT proof of principal isolation or kernel-only writes.

The same role can also INSERT listings directly. Two real connections each insert an offer of two copies and force deferred validators while both transactions are uncommitted. Both see a valid own snapshot. Both then COMMIT. Actual final state is owned=5, offered=4, pinned=2. The acceptance assertion commitments<=owned fails. The full normal database gate retains this failure. No timeouts, retries or assertions are weakened; no `skip`/expected-failure annotation hides it.

## Historical decision request — now answered by approved writer-boundary-r2

Specify an enforceable guarded-write authority seam compatible with the approved services before resuming this acceptance. A role granted raw DML cannot distinguish the TypeScript caller. Revoking DML without supplying an authorized write interface would break legitimate services. Client-set GUCs/session flags, advisory-lock conventions and `SECURITY DEFINER` wrappers accepting arbitrary caller SQL are not an authority boundary.

An owner-controlled fixed SQL/API command interface with complete lock-set acquisition at entry is one possible design direction, but changes callback/write ownership and must be allocated and approved by the design owner, not improvised in B1. Server-side resolved principal/session/capability trust must remain explicit; database role separation does not independently authenticate a supplied user ID. No late trigger-acquired User/stock locks or silent isolation/transaction-architecture replacement is authorized.

B1 owns implementation of the settled schema/privilege and guarded-path contract. B9 owns deployment of separate migrator/owner versus runtime credentials and actual runtime proof. There is deliberately no deployable grant/bootstrap script here that pretends to close the unresolved seam.

Keep B1 incomplete and dependent B2/I1 gated. Preserve the red direct-writer test for remediation and independent QA.
