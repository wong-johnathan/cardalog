# B1 runtime writer boundary — approved r2, partial implementation, NOT COMPLETE

Current authority: writer-boundary-r2 REPORT sections4–9 and ACCEPTANCE_MATRIX,
approved by Johnathan's “Approve writer” and allocated in B1_CONTINUATION_003.
The decision request below is preserved historical continuation002 evidence,
not a request to reapprove the already-approved amendment.

Continuation003 implements only the actual-isolation precondition and legacy
validator function/column-ACL installation slice. See WRITER_FUNCTION_CONTRACT.md.
No private admission context, complete DB-owned entry recipe, immediate DML gate,
one-use ticket or fresh-receipt/seal lifecycle is installed yet. Raw DML still
overcommits on the preserved test. This is not a deployable boundary or B1 pass.

The approved transaction implementation uses Prisma interactive transactions at READ COMMITTED. `executeGuarded` and its server-defined callbacks directly issue SQL with the runtime connection's role. The callback is trusted server code, not a SQL access-control boundary.

## Actual disposable PostgreSQL evidence

`tests/db/transactions/runtime-role.test.ts` creates a unique disposable LOGIN role with NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOINHERIT, NOREPLICATION and NOBYPASSRLS. It owns no application schema/table/function. Role and password exist only for the synthetic test cluster and are removed after the test; no production provisioner is supplied here.

The candidate role can execute two concurrent legitimate `executeGuarded` fixture mutations. It is denied schema DDL, trigger disabling, replica-mode constraint bypass, assuming the owner role, TRUNCATE and direct retained-ciphertext reads. These are positive least-privilege observations, NOT proof of principal isolation or kernel-only writes.

The same role can also INSERT listings directly. Two real connections each insert an offer of two copies and force deferred validators while both transactions are uncommitted. Both see a valid own snapshot. Both then COMMIT. Actual final state is owned=5, offered=4, pinned=2. The acceptance assertion commitments<=owned fails. The full normal database gate retains this failure. No timeouts, retries or assertions are weakened; no `skip`/expected-failure annotation hides it.

## Historical decision request — now answered by approved writer-boundary-r2

Specify an enforceable guarded-write authority seam compatible with the approved services before resuming this acceptance. A role granted raw DML cannot distinguish the TypeScript caller. Revoking DML without supplying an authorized write interface would break legitimate services. Client-set GUCs/session flags, advisory-lock conventions and `SECURITY DEFINER` wrappers accepting arbitrary caller SQL are not an authority boundary.

An owner-controlled fixed SQL/API command interface with complete lock-set acquisition at entry is one possible design direction, but changes callback/write ownership and must be allocated and approved by the design owner, not improvised in B1. Server-side resolved principal/session/capability trust must remain explicit; database role separation does not independently authenticate a supplied user ID. No late trigger-acquired User/stock locks or silent isolation/transaction-architecture replacement is authorized.

B1 owns implementation of the settled schema/privilege and guarded-path contract. B9 owns deployment of separate migrator/owner versus runtime credentials and actual runtime proof. There is deliberately no deployable grant/bootstrap script here that pretends to close the unresolved seam.

Keep B1 incomplete and dependent B2/I1 gated. Preserve the red direct-writer test for remediation and independent QA.
