# B8 deletion — contract compatibility checkpoint (NOT implementation completion)

Task: t_a2d9fb0f. Worktree: /opt/data/cardalog-team/implementation/worktrees/b8-deletion.
Branch: cardalog/b8-deletion. Starting SHA: e641c05d710b73c448e0cc6ef5aeb659a8874009.
The checkpoint commit is recorded on the task after this document is committed.

## Disposition

BLOCKED pending lead compatibility clarification. The approved option-A split/compaction is accepted and is not being reopened. No migration025, schema change, production behavior, key backend or placeholder recipe has been added. Do not release retention/integration/F3 from this checkpoint or treat it as B8 acceptance.

The closed DTO and read paths contain two seams not represented in b8-contract-r1's minimal projection fields/ownership allocation:

1. IMPLEMENTATION_CONTRACT.md:40 requires the existing authorized role DTO shape. CounterpartBusiness at line38 does not provide an accepted revision. Existing SellerReservationSchema at src/contracts/deals.ts:62–68 requires nonnull current_revision with revision_id, revision_no, quantity, agreed price, effective cost total, recorded/defaulted counts, cause and accepted_at. The required projection also needs listing_id/due_at/version; some can be derived or separately preserved, but an invented accepted revision is not acceptable. The specified compaction removes the original ReservationRevision chain. statusSeller/projectSellerReservation at src/server/deals/service.ts:531–538,563–579 still requires it. Please pin the compacted terminal DTO/mapping or explicitly authorize the additional independently-owned fields needed to preserve the shape. No full private-chain copy is proposed.
2. Preserving counterpart-authored messages while removing subject identity and obsolete listings needs a neutral detached conversation representation. Conversation has NOT NULL listing_id/buyer_id/seller_id FKs. MessagesService.conversation at src/server/messages/service.ts:34–37 inner-joins Listing; ThreadSchema and ThreadSummarySchema at src/contracts/social.ts:35–42 require both participant IDs and listing ID. Schema-only null/detach cannot preserve reads: it fails the DTO, and a removed Listing loses the thread through the inner join. TASK_PLAN.md:31 assigns B4 compatibility but does not allocate src/contracts/social.ts or src/server/messages/service.ts. Please allocate those narrow compatibility seams and pin the neutral deleted participant/listing representation, including read/ACK behavior. Do not solve this by deleting survivor-authored messages or keeping deleted identity in ordinary tables.

These are lead-level compatibility clarifications under the existing design, not a request to change the approved retention duration/security policy or reopen option A. Lead notified on t_e91dc8aa, comment453.

## Executable evidence

New diagnostic files (not acceptance tests):
- docs/b8/evidence/deletion-contract-probe.ts
- docs/b8/evidence/run-deletion-contract-probe.mjs
- docs/b8/evidence/deletion-contract-probe.log

From repository root:

    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-contract-probe.mjs

Actual exit0. Existing suite gate acquired, quiet window had no foreign heavy work. Actual disposable PostgreSQL server_version_num170006 installed all existing001–024 migrations. Migrator-only synthetic fixtures inspect the catalogue and exercise null detach attempts; they deliberately do NOT establish restricted-runtime admission/security correctness.

Observed:
- A minimal terminal business payload does not parse as SellerReservation: missing listing_id, due_at, version, current_revision.
- A detached thread and thread summary do not parse: null listing_id/seller_id rejected.
- PostgreSQL confirms all three Conversation parent columns nonnullable and FK-backed; each isolated UPDATE to NULL fails SQLSTATE23502.
- One synthetic survivor-authored message remains before any deletion. No deletion orchestration was exercised.

The diagnostic exits0 because it collected observations; those failures are NOT green deletion ACs. It is outside the test suites so it does not freeze missing deletion behavior as a desired invariant.

Other actual commands:
- node docs/b8/verify-prerequisites.mjs: exit0;24 historical migration byte identities and pinned prerequisite ancestry PASS. No025 exists.
- git diff --no-index pnpm-lock.yaml /opt/data/cardalog-team/implementation/worktrees/b8-sharing-export/pnpm-lock.yaml: exit0. Copied existing pinned node_modules into this worktree (not a shared generated-client/build symlink, no package/config/lock edit or infrastructure install).
- First eslint diagnostic check exit0; first tsc --noEmit exit2: diagnostic helper was too narrowly typed, plus local Prisma client not generated. Fixed only the diagnostic's generic type and generated the client.
- node_modules/.bin/prisma generate: exit0, Prisma7.10.1, local generated output only.
- node_modules/.bin/eslint docs/b8/evidence/deletion-contract-probe.ts --max-warnings 0: exit0.
- node_modules/.bin/tsc --noEmit: exit0 after the above correction.
- node --test tests/lifecycle/key-deadline-checkpoint.mjs: exit0;1 pass,0 fail,0 skip. Negative evidence: backup key still decrypts after active key unlink; irreversible destruction NOT proven.
- git diff --check: exit0.

The initial diagnostic executed successfully; the durable runner was rerun after the type correction, also exit0. No production behavior red-to-green claim. Full unit/database suites, worker typecheck, Next/image builds and independent QA were NOT RUN in this compatibility checkpoint.

## Status matrix

| Obligation | Actual state |
| --- | --- |
| Prerequisite001–024 byte audit | PASS, static audit only |
| Existing DTO/FK compatibility probe | EXECUTED, incompatible current representation recorded |
| Split/compaction025 and B4 compatibility | BLOCKED pending precise compatibility contract; NOT IMPLEMENTED |
| State machine, bounded batches, committed calendar deadline, finalization recovery | NOT IMPLEMENTED/NOT TESTED |
| Retention tables/repository API/body manifest/checksum handoff | NOT AVAILABLE; no placeholder025 |
| Real restricted-runtime deletion/security tests | NOT RUN |
| Probe synthetic data | NON-SECURITY diagnostic only; real PostgreSQL, not a fixture destruction authority |
| External envelope/journal/irreversible key destruction/backup/restore | BLOCKED/NOT TESTED, unchanged |
| B8, release, external publication, deployment | NOT ACCEPTED/NOT AUTHORIZED; none performed |

Resume in this same isolated worktree after the lead pins the two mappings and compatibility ownership. Preserve the diagnostic output; implement and run actual acceptance tests rather than treating the probe as deletion implementation evidence. No migration or exact repository method/table contract may be inferred from this checkpoint.
