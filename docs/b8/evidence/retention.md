# B8 retention — blocked prerequisite inspection, not implementation completion

Task t_718224c3, branch cardalog/b8-retention, isolated workspace
/opt/data/cardalog-team/implementation/worktrees/b8-retention.

Starting contract SHA: e641c05d710b73c448e0cc6ef5aeb659a8874009.
Explicitly merged exact clean deletion handoff
5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca with --no-ff.
Merge SHA: a21fcab68eb0fa6e6f6fd849233262d4a255d0e8.
The evidence-only checkpoint SHA is recorded on the task after commit.

## Disposition

NOT COMPLETE. No retention production implementation or new tests were written.
The schema-owner handoff explicitly leaves required privileged retention SQL
seams outstanding (docs/b8/evidence/deletion.md:75–77). Those must be supplied
by the sole025 owner through the lead. Retention cannot implement them by
changing migrations/provisioners/shared contracts, granting direct raw access,
using a superuser repository, or duplicating compaction SQL.

This is an internal shared-interface dependency, distinct from the existing
external irreversible-key P1 launch blocker. It does not reopen the approved
option-A representation, request weaker security, or require paid infrastructure.
Independent key/envelope/queue work remains possible, but does not satisfy this
card's mandatory end-to-end database/restore/read/purge acceptance criteria.

## Observed missing shared interfaces

prisma/deletion-contract.ts:3–14 exports deletion entries and two retention
entries: retention_claim_cleanup_v1 and retention_finish_cleanup_v1. These are
sufficient for physical cleanup claim/ack orchestration, not the following:

1. Authorized retained evidence read/current-clock gate with audit privilege,
   exact microsecond deadlines, no ordinary raw table/staging grants, and no
   cursor/long-transaction bypass. Migration025's current-clock view is present;
   no narrowly audited privileged read recipe is handed off.
2. Journal delivery claim/ack/recovery with immutable event identity/times,
   fencing, bounded retry/quarantine and duplicate-event conflict handling.
3. Inventory registration/reconciliation and observed expiry updates for backup,
   object versions and journal; journal retirement must require verified expiry
   of pre-purge backup/object inventory. Unknown inventory must keep restore sealed.
4. Sealed restore application of current suppression events through the existing
   guarded deletion/compaction recipes, with credentials/session scrubbing and
   reconciliation before any traffic enablement. No deadline reset.
5. Bounded physical retained-payload purge and abandoned staging cleanup through
   closed admission, including atomic phase/checkpoint/queue transitions.

The owner must publish exact supported SQL signatures, capability registration,
ACL/body contracts and typed repository interfaces; this report does not invent
an API that another worker must silently accept.

Concrete permissions evidence: prisma/provision-deletion-owner.ts:14 grants the
NOLOGIN owner only INSERT for FinalizationJournalEvent and RetainedEvidence;
RetentionInventory is absent from deletionWrites. Guarded tables reject ordinary
writes. A direct UPDATE/DELETE implementation in retention would therefore be
both unauthorized and incompatible with current admission/ACL contracts.

Routing: comment469 on t_a2d9fb0f requests the missing interfaces; comment470 on
lead integration t_7cca9506 requests coordinator routing to the sole025 owner.
Do not put a correction task behind this retention card or its integration child,
which would create a prerequisite cycle. No follow-up card was self-assigned.

## Actual commands/results this run

- git status --short / git branch --show-current / git rev-parse HEAD: clean
  initial branch cardalog/b8-retention at exact contract SHA above.
- Parent worktree git status --short / git rev-parse HEAD: clean at exact5506eb4.
- git merge --no-ff 5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca
  -m 'merge: integrate exact deletion 025 prerequisite for retention': exit0,
  clean automatic merge, resulting a21fcab68eb0fa6e6f6fd849233262d4a255d0e8.
- git merge-base --is-ancestor 5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca HEAD:
  exit0.
- git diff --exit-code 5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca HEAD
  -- prisma src app tests: exit0. No implementation/schema/test difference.
- sha256sum migration025 and function-body-contract-025.json: exit0, respectively
  f7d330ca14f3f6dc6d2612600ed658adfaa87374694210563966f191c62e2c94 and
  70e1e3c5d4d31b682ee5b7206923efd452141cd260b3d3a6eb2422297babb7d3.
- node --test tests/lifecycle/key-deadline-checkpoint.mjs: exit0, 1 passed,
  0 failed, 0 skipped. Actual output: backup key decrypted ciphertext after
  active key unlink; irreversible expiry NOT PROVEN. File bytes unchanged.
- test -d node_modules: exit1. No dependencies installed/copied; this is not an
  infrastructure blocker claim. Existing pinned local tooling can be provisioned
  following TASK_PLAN once the shared SQL prerequisite is supplied.

No fresh PostgreSQL, unit, lint, typecheck or build run. Parent's138 PostgreSQL
and324 unit passes are upstream evidence only, not new retention verification.
No new behavior change means no red-to-green claim.

## Status matrix

| Obligation | State |
| --- | --- |
| Exact deletion025 merge/ancestry/checksum | VERIFIED this run |
| Negative filesystem-copy test | PASS1/1; proves unsafe unlink only |
| Existing cutoff view/deletion/cleanup queue | Preserved upstream implementation; not freshly PG-tested here |
| New retention orchestration/read/journal/restore/purge | NOT IMPLEMENTED; missing owner-supplied SQL contracts |
| New encryption/destruction/test-double evidence | NONE added |
| External authority/encryption/current journal | UNAVAILABLE; defaults unchanged and fail-closed |
| Exact-deadline destruction/worker-down/backup-copy resistance | BLOCKED; human-authorized service plus disposable integration and independent verification required |
| Combined integration/independent QA/B8 acceptance/release | NOT ACCEPTED; downstream remains gated |

No schema/provisioner/DTO/kernel/B4 edits, migration026, local key backend,
credentials, paid service, infrastructure installation, remote action, main write,
publication, deployment, or human-gate transition.
