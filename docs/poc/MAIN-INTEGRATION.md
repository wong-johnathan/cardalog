# Main integration and guarded image publication

## Candidate, authority and ancestry

Intended PR base: `636fca0057bcd36f0cdcb540630dfb839388a0d5`.
Accepted private Compose PoC checkpoint: `be0a62141d4c7008c0fab551ce005eef0189cb98`.
R6 source branch: `cardalog/poc-compose-password`, repository
`wong-johnathan/cardalog`. The resulting candidate is the commit containing
this document; resolve its full SHA with `git rev-parse HEAD` and match it to
`SOURCE-INVENTORY.json` and `REPORT.md` in the durable R6 handoff directory:

`/opt/data/cardalog-team/workspace/handoffs/POC-COMPOSE-PASSWORD-20261127T061901Z/R6-CI-SECURITY/`

This avoids a self-referential commit hash inside its own tree. The handoff
records the immutable final SHA, per-file hashes and executed-source bindings.
No mutable branch name alone establishes acceptance.

Checkpoint ancestry, oldest first:

- `6dd5a176e9e1d3f69221b7ff6659c37b8682f54b`: password-only persistent PoC.
- `e82e378dd0c4e0f8548f5ebdae425b61993a2a94`: mail parsing/logout/reset corrections.
- `cf04fb86176da2213c7847d110cee72163227065`: inventory origin-policy alignment.
- `cab97c71e0961f07fb88f2c9ac460d90ae4ccbad`: real KEEP verb/safe smoke failures.
- `be0a62141d4c7008c0fab551ce005eef0189cb98`: authorized pending staging-key observation.
- R6: compatible dependency/security fixes, runner/verification infrastructure,
  measured unit coverage, publication policy/tests and integration documentation.

R6 owns root tooling/lock/scripts/workflows/tests and these PoC docs only.
Application routes, UI, domain/worker/admin implementation, Dockerfile, Compose
services, the actual journey and all accepted Prisma bytes remain unchanged.
Check both ancestry and `git diff --exit-code 636fca0057bcd36f0cdcb540630dfb839388a0d5 -- prisma`.
Do not merge unrelated/unfinished branches under the phrase “merge everything”.

Johnathan's original R6 brief and in-flight `PUBLISHING-ADDENDUM.md` /
`PUBLISH-MERGE-AUTHORIZATION.md` reserve external actions for the default
coordinator and guarded Actions. Developer authority ends at local commit and
handoff, not push/PR/main/settings/registry/deployment.

## Main bootstrap and PR sequence

Main was absent at discovery. The coordinator subsequently created it at the
already published checkpoint above, without overwriting an existing ref.
Read-only `git ls-remote` confirmed that base; the coordinator reports draft
PR [#1](https://github.com/wong-johnathan/cardalog/pull/1), PoC branch to main.
The developer did not create either remote object. Re-read current PR head/base
and remote refs before any further action; an earlier discovery is not current
publication evidence.

1. Independently review/QA the exact local R6 head and residual failures.
2. Only the named coordinator publishes that authorized feature head and reads
   back the remote SHA/PR. PR and feature runs never log in or publish images.
3. Enumerate required checks for the exact PR revision (and associate any
   synthetic merge SHA with its head). Missing, failed, skipped, cancelled,
   pending or stale required checks are not acceptance.
4. Do not mark the draft ready/merge while required gates are red. Obtain and
   record the standing exact-candidate human merge gate after green CI and QA;
   use a SHA-preconditioned PR merge, no direct-main push/protection bypass.
5. The trusted main-push workflow verifies that revision again before image
   publication. This is not a production/NAS rollout or global release approval.

## Actual CI graph and required checks

`.github/workflows/verify.yml` runs on pull requests and pushes to `main` and
`cardalog/poc-compose-password`, with `contents: read`, no retained checkout
credentials, verified exact action SHAs and finite job timeouts.

| Required job | Executed gate |
| --- | --- |
| quality | Frozen install, whole-graph pnpm audit, ESLint, app and worker TS, static PoC isolation controls |
| unit | Prisma generate, actual Vitest unit tests with V8 coverage reports |
| postgres | Explicit opt-in disposable PostgreSQL 17.6, real driver probe, full DB migrations/invariants/concurrency including long delayed uploads; deployed-role PoC probe |
| browser | Fresh production build and existing Chromium/component/browser suites; separate password-disabled deployment presentation |
| build | Production Next webpack build and worker compilation |
| image | Nonpublishing Docker build of the existing single image, `push: false` |
| compose | Reusable `.github/workflows/poc-compose.yml`: real image/stack/auth/Mailpit/worker/private storage/restarts/reset journey |
| load | Existing fail-closed `pnpm test:load`; currently no implemented load suite |

`publish` has all eight as direct `needs`. GitHub's normal success dependency
gating plus a main-push/repository guard restrict entry; a second executable
policy validates the exact checkout SHA and the complete success result map
before checking secrets or logging in. Negative tests exercise other events,
branches/repos, wrong/short SHAs, every failed/skipped/cancelled/pending/missing
gate, missing secrets and invalid digests. YAML tests inspect the real job,
checkout/ref/tags, action pins, complete needs and absence of registry secrets
from PR/feature jobs. No `pull_request_target` or `continue-on-error` bypass.

The reusable smoke retains its genuine assertions and uniquely named disposable
volumes; standalone manual dispatch remains nonpublishing. Only synthetic
smoke projects are torn down with volumes. Normal persistent PoC operations
must not use that destructive cleanup.

Artifacts are allowlisted coverage summaries/LCOV, the existing sanitized
Compose execution JSON and validated publication digest metadata. No `.env`,
mail bodies, cookies/tokens, traces, broad raw private logs or node_modules are
uploaded. Build-push's automatic raw build-record upload is disabled.

## Local/CI parity and limitations

Use pinned `pnpm@10.34.8` (for example `npm exec --yes --package=pnpm@10.34.8 --
pnpm <command>`); do not install a global replacement. Node remains 26.5.1.

- Run `pnpm install --frozen-lockfile`, `pnpm audit`, `pnpm lint`,
  `pnpm typecheck`, `pnpm typecheck:worker`, `pnpm test:coverage`, `pnpm build`.
- `CARDALOG_DISPOSABLE_DB=1 pnpm verify` runs the full existing local entry point,
  including real probe/DB/browser/load. It is intentionally nonzero while any
  required local gate fails; `--local` is only a subset, not a workaround.
- The probe/DB runner creates and cleans its own random loopback test cluster
  when no explicit test URL is supplied. Explicit targets still require opt-in
  and a database name ending `_test`. No production DATABASE_URL fallback.
- NAS worktrees retain the same shared flock and quiet-window scan. Only an
  explicit GitHub Actions runner uses an absolute RUNNER_TEMP-local lock; CI
  jobs have isolated hosts. No lock deletion, serialization or privilege bypass.
  DB/browser files run one at a time to bound shared-runner pressure; the actual
  multi-connection/process races inside tests, original deadlines and all
  assertions remain intact. No test retry or timeout inflation was introduced.
  Static Compose checks retain the local standalone binary and select the Docker
  Compose plugin on hosted runners instead of requiring a NAS-specific path.
- Browser execution owns a bounded loopback server from the built checkout and
  reaps it after failure. Build first. Locally use the existing authorized
  Chromium via CHROMIUM_EXECUTABLE_PATH; do not download/install another browser
  to hide a missing capability. CI explicitly installs Chromium on its runner.
- The enabled browser run has an existing conditional password-off case; the
  separate AUTH_PASSWORD_ENABLED=false run must actually exercise that case.
  A conditional skip alone is not evidence for the off deployment.
- Local image build/actual Compose require a usable authorized Docker daemon.
  It is unavailable on the implementation host. Static Compose rendering is
  not runtime evidence. Hosted Docker/Compose must be verified at the new SHA;
  R5's historical successful run does not accept changed R6 dependencies.
- V8 coverage includes unimported production TS/TSX under app/src/ops, excluding
  generated Prisma client output only. It is a unit baseline, not DB/browser
  combined coverage or a user-approved percentage threshold. No existing
  threshold was reduced; deciding a mandatory percentage remains explicit policy.

The supplied Lorcana server/client/Express/nginx workflow is not the Cardalog
layout. There are no separate server/client images or client directory install;
root Next.js, same-repository worker/admin, pnpm and one image are retained.
Node22 was an example, not a reason to downgrade a tested runtime. Docker Hub
publication is now real guarded configuration, not evidence it has executed.

## Docker Hub publication and image use

Only trusted main pushes after all required same-revision gates may use secret
names `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. Missing names fail safely;
values are never read by developers or written to evidence. Actions builds
from the exact full-SHA checkout and publishes:

- `docker.io/wongjohnathanwh741/cardalog:<full-commit-sha>`
- `docker.io/wongjohnathanwh741/cardalog:latest`

One image supports the existing web default, worker and admin commands. A
validated `sha256:<64hex>` digest is recorded by the publisher. The coordinator
must actually read back both registry manifests and compare their digests to
that output. A YAML declaration, secret metadata or synthetic digest test does
not establish login/push success. No image has been published by the developer.

After successful execution/read-back, an operator may pull the exact SHA tag:

    docker pull docker.io/wongjohnathanwh741/cardalog:<full-commit-sha>

For reproducible use prefer the verified immutable manifest digest:

    docker pull docker.io/wongjohnathanwh741/cardalog@sha256:<verified-digest>

These are usage examples, not executed pulls or deployment instructions.
`:latest` is a convenience convention, never a safe deployment/rollback pin.

## Readiness, held work and rollback

R6 is integration preparation, not release acceptance. The durable REPORT
contains actual commands, totals, failures and exact resulting candidate.
No implemented B9 load suite currently exists: the required 100k catalogue /
10k holdings, 20 concurrent readers, ten-minute steady state, hardware profile,
latency/error measurements and mobile lab evidence have not been established.
Do not substitute an empty unit suite or toy SELECT for those requirements.
The current synthetic CatalogueReader materializes the catalogue before
filtering/detail; that is a query-design risk, not a measured SLO failure here.
B9/lead must scope and verify the real gate on approved disposable resources.
Other domain/browser failures discovered by full verification must be routed to
their existing owners rather than relabelled as harness defects.

Original B8/B9/F3/I1/QA holds, external irreversible key expiry, physical cleanup,
provider clearance, worker SLA, sealed backup/restore and measured RPO/RTO remain
unchanged. No live providers or AI were called. A clean npm advisory result is
not an image OS/CVE audit or proof of universal runtime security.

Rollback considerations: preserve the R5 source checkpoint/evidence, current
immutable image digest and a protected consistent DB/object snapshot. R6 edits
no Prisma migration bytes and authorizes no lossy down migration. Do not roll
back to known-vulnerable dependencies for public exposure. Any candidate change
invalidates affected exact-SHA QA/CI/authority; use reviewed forward correction
or an explicitly authorized revert through a PR. No automatic volume removal,
registry retagging, credential change, deployment or main mutation is authorized
by this document.
