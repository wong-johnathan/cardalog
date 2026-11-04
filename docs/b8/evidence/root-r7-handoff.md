# B8 continuation root reconciliation — software handoff only

Task cardalog/t_9ddc78e8. This phase only merges the exact independently verified continuation and reconciles evidence. It does not implement another schema/application slice or approve B8, F3/026, publication, deployment or release.

## Exact lineage

- Preserved root base e641c05d710b73c448e0cc6ef5aeb659a8874009, clean before merge; b39 sharing/export/key checkpoint preserved.
- Independently reviewed integrated input 5d4bc2b5e9c32662cf73e5ee17041ecaa7b56c0a explicitly merged with --no-ff, no conflicts.
- Root merge efc89edf806137cff89f1935522e20b4c4cb5622. Entire tree equals the reviewed input immediately after merge (`git diff --exit-code <input> HEAD`, exit0).
- Verified accepted B5/B6, B7 test-only, sharing, sole025 3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc and retention69ad6f76ba842e984d926a3b92439656745531cc ancestors; see root-r7-audit.json.
- Final handoff commit adds only this root report, read-only audit script, audit JSON and negative-test log. Its exact SHA is recorded in the durable workspace handoff and Kanban transition rather than self-referentially here.

## Independent verification consumed, not rerun by this root

Authoritative report /opt/data/cardalog-team/workspace/qa-r4/B8/r7/TEST_REPORT.md, independently rehashed SHA256 afd9324b3155ec55d295c06383efe375eae662bd8c48b87494db019e3292fe14. Stable pointer workspace/qa-r4/B8/TEST_REPORT.md names this exact input. QA t_bcf7ecbc reports implemented backend software PASS / complete B8 and release BLOCKED. Earlier87767c33 rejection remains historical; QA-01 is fixed only at the new SHA.

QA actually reran:387 unit/47 files;101 focused lifecycle real-PG/22 files;645 full real-PG/110 files;zero failures/skips. Focused cases repeat within full suite. Generate/lint/app+worker types/Next build44/negative copied-key1 pass, fresh001–025 versus populated001–024→025 parity across10 surfaces with5 sensitivity controls pass. Independent original minimum reproduction and six actual seal-input role/provenance cases pass. Actual built-server guarded sharing/export/revocation/conditional-cache HTTP checks and downloaded CSV parser/five-game omission checks pass. These counts are QA evidence, not newly executed root tests.

## Commands actually executed by this root

- Read-only git status/branch/rev-parse/show/ancestry/diff inspection, exit0, clean starting root.
- `git merge --no-ff 5d4bc2b5e9c32662cf73e5ee17041ecaa7b56c0a -m "merge: reconcile independently verified B8 R7 software continuation"`, exit0; resulting merge above.
- `git diff --exit-code 5d4bc2b5e9c32662cf73e5ee17041ecaa7b56c0a HEAD`, exit0 before evidence additions: exact full-tree equality.
- `python3 docs/b8/evidence/audit-root-r7.py > docs/b8/evidence/root-r7-audit.json`, exit0:24 historical hashes unchanged,25 unique ordered migration numbers/no026, eight accepted ancestors, exact025/body/protected/negative hashes and QA report hash verified.
- `node --test tests/lifecycle/key-deadline-checkpoint.mjs > docs/b8/evidence/root-r7-negative.log 2>&1`, exit0:1 pass/0 fail/0 skip. This NEGATIVE evidence confirms a copied key still decrypts after active unlink; it does not prove destruction.
- `git diff --check`, exit0. Final source comparison/clean status recorded in transition and workspace handoff.

No application/schema/test repairs, new behavior, TDD cycle or heavy DB/build rerun in this handoff-only phase. An initial inline Python context-read command was policy-refused before execution; explicit Python script subsequently read the saved context. jq was absent (exit127); no install/policy change followed.

## Status and remaining ownership

| Scope | Status |
|---|---|
| Sharing/export consent, contact-off privacy, formula-safe ordinary CSV/decklist omissions | IMPLEMENTED/TESTED backend + actual independent HTTP/download; rendered UI not accepted |
| Pending both roles/cleanup, revoke-first, fenced bounded batches, reconciliation/no-restamp/calendar completion | IMPLEMENTED/TESTED software with real restricted-LOGIN PG; external finalization seam remains unproved |
| Original/sequential role-private minimum and counterpart acquisition/resale/correction/financial truth | IMPLEMENTED/TESTED at reviewed input; prior QA-01 fixed, no neutral full private chain |
| Revised G02 current-clock new-access cutoff, wrapper copy/error/redaction and raw-role denials | IMPLEMENTED/TESTED SQL/software only. Approved preauthorized delayed ciphertext is not a violation; unchanged old-policy RED remains historical |
| Encryption/key/journal/inventory/physical-cleanup successes | NON-SECURITY synthetic adapters only, including fake EXTERNAL_VERIFIED labels/01 ciphertext; not actual crypto/authority/expiry/restore evidence |
| Production authority/envelope/read/finalization/launch and restore | Fail-closed UNAVAILABLE defaults; test doubles cannot pass launch; restore remains sealed |
| G02-X01 exact irreversible destruction, workers-down execution, key/backup-copy and current journal restore resistance | BLOCKED P1; coordinator/CTO/Johnathan must separately authorize concrete non-rewindable authority + disposable independent integration. Original t_ea0c16a0 and human t_e66cb97e unchanged |
| G04 rendered HTML/noindex/metadata/sitemap, cross-session browser cache, mobile/keyboard/download UI | NOT TESTED; existing F4/B9/QA ownership. Actual share pages404 in this backend-only candidate |
| G05 runnable daemon/hourly<=1h, image/container, full CI, physical backup/object/PITR/restore | BLOCKED/NOT TESTED; worker entry remains no-op stub, Docker daemon unavailable per QA. Existing B0/B9/lead/external owners |
| G03 exact16MiB positive boundary | P2 test enhancement requested by QA through existing lead/sole025 owner; not a demonstrated blocking defect or capacity/performance claim |

The root now supplies a tested025-bearing source for existing lead-confirmed sequential F3 ownership transfer; it does not itself unblock F3 or authorize026 execution. F3 must explicitly merge the final root exact SHA and preserve025 byte-for-byte, then follow its existing lead amendment/tests/integration/QA. No new cards/graph, human-gate changes, remote/main writes, push/PR, installation, service/credential changes, spending or deployment.

Migration025 SHA256710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0; body02583d6a49ee7623f5e37a9d711d21514be5a1d1addf54a5d504b7500510e43de44; protected025d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1. Sole schema ownership unchanged; no026.
