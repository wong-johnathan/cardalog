B7 catalogue fixture boundary

This directory contains authored synthetic test data, NOT recorded responses from
Scryfall, TCGdex, Grand Archive Index, Riftcodex, LorcanaJSON or TCGCSV. Names,
rules, IDs, sets, prices and dates are explicitly synthetic. There is no provider
fetch, scraping, image, SDK or rights-clearance fixture. The corpus is not evidence
of full English physical singles/promo/finish coverage in any real game.

Production sourcing stays disabled. P1 SOURCE_USE_LEDGER.json / COVERAGE_GAPS.json
under the approved project workspace remain immutable evidence; upstream rights
and mapping gaps U-S1..S6 are unresolved. Neither ledger integrity checks nor a
successful fixture database import grants production enablement. Non-USD fields
are never converted or relabelled. No private acquisition cost is a reference.

Transport and identity
  UUIDs and opaque source IDs are strings. Namespace is (game,source,source_id).
  Monetary transport is {amount_cents:"<integer>",currency:"USD"}; database cents
  are bigint. Null remains missing. Catalogue identity is Card -> Printing ->
  Variant(finish,language). Condition belongs to physical stock, not catalogue.
  Ingestion computes deterministic source-namespaced UUIDs on the server. Names
  cannot merge identities. Existing (game,name) uniqueness means an unrelated
  identity with the same name is quarantined, not re-keyed by inference.

  Historical 001 CHECKs restrict stored Printing/Variant language to en. DTOs can
  represent other languages, but 022 must quarantine those rows rather than
  weaken frozen constraints. Language expansion requires separate authorization.
  NORMAL/FOIL are the authored fixture mapping, not all real-game finishes.

Guarded ingestion
  provisionGuardOwner/provisionJobOwner retain exact body/ACL/object inventories.
  Operator provisioning must explicitly register login+command recipe and
  ingestion.v1/ingestion/source:game capability rows. Migration creates no runtime
  grants, accounts or provider enablement. IngestPage.v1, IngestFailure.v1 and
  IngestReplay.v1 are the only closed commands for this recipe.

  Claim/renew/takeover use existing jobs partitions and leases, maximum60s.
  Every page enters, plans, applies exact typed tickets, checkpoints, receipts and
  seals in one SQL statement/transaction. Exact run_id/fence/lease and partition
  are checked. Different services cannot consume each other's jobs. Duplicate
  source/cursor payloads recover their existing receipt; changed payload conflicts.
  Checkpoint cursor is opaque and must match previous_cursor exactly. Data and
  cursor roll back together. No source omission causes deletions of catalogue,
  prices, lots or stock. No network operations occur inside the transaction.

  Unknown field/image rights store no content; quarantine retains namespace,
  classification, mapping revision and a SHA-256 payload digest, never raw art or
  private payload. Older observations and same-time conflicts quarantine and
  preserve last-good truth. Printing metadata conflicts are quarantined rather
  than automatically replacing faces/release/promo metadata.

  A separate operator-provisioned IngestReplay.v1 command is required for <=100
  matching source/game quarantine IDs plus an explicitly corrected authored page.
  Replay advances from the current checkpoint, never rewinds it; original poison
  evidence is retained. The scoped receipt hash binds the replay references and
  page. The caller must retain its authorized staged fixture artifact to reproduce
  the digest; the database deliberately does not retain arbitrary source payloads.

  Retry delays use deterministic injected jitter for tests, max5 retries and cap
  1h. The worker returns a delay, never holds a transaction while sleeping. Renew
  the lease before a later attempt; an expired worker may not advance progress.
  The worker module is a restricted-login library. B9 owns process/scheduling
  registration; src/worker/index.ts remains the inherited unregistered bootstrap.
  A long-running fixture partition remains RUNNING: final snapshot completion/new
  run lifecycle registration is not implemented by this bounded page interface.

Read models / frontend seam
  getCatalogueReader() and CatalogueReader(db, fixtureMode) implement browse,
  detail, history, movers and set denominator reads. CATALOGUE_MODE=fixture reads
  only SYNTHETIC:v1 rows with an adjacent synthetic/coverage notice. The default
  returns production unavailable, not fixture content masquerading as live data.
  Database creation is lazy. No User/Lot/finance/chat tables are used by the
  public reader. publicCard allowlists fields and always returns labelled missing
  art. Unknown detail/set is NOT_FOUND; no guessed fallback identity.

  GET /api/catalogue: game,q,sort,page,page_size,set,rarity,type,finish,language and
  game-specific facets. Incompatible facets are cleared and named in
  cleared_facets. Duplicate URL keys/unknown fields reject. Explicit game=ALL is
  retained. The read model never saves preferences. Search is deterministic
  case-insensitive containment and prefix relevance; names/IDs break sort ties.
  This implementation reads the bounded fixture corpus before filtering and makes
  no production-scale query-plan or performance claim.
  GET /api/catalogue/cards/{variant_uuid}
  GET /api/catalogue/cards/{variant_uuid}/history?from=<UTC>&to=<UTC>
  GET /api/catalogue/movers?from=<UTC>&to=<UTC>
  GET /api/catalogue/sets/{GAME:set_code}?mode=PRINTINGS|ALL_FINISHES&include_promos=false|true

  History explicitly emits missing UTC days and semantic/currency breaks; never
  interpolates. Movers require exact comparable USD endpoint windows, excluding
  missing/zero baselines and changed semantics; signed basis-point percentages
  truncate toward zero. Reference quotes are finish-scoped, not condition-specific
  or realizable sale proceeds; >24h stale is distinct. Stale quotes are not used in
  missing-copy cost estimates. Set default is one target per English printing,
  optional all-finish denominator, promos off. Public set response requests no
  holdings. Owner-specific completion uses the separate private seam below.

Private owner set-completion overlay (F2 AC-019)
  GET /api/catalogue/sets/{GAME:set_code}/owner-completion
    ?mode=PRINTINGS|ALL_FINISHES&include_promos=false|true
  Same defaults/identity/finish/promo model as the public set reader. The opaque
  session cookie determines the owner; owner/user identifiers are not accepted
  in query/body. Unknown/duplicate query fields reject. Anonymous/invalid,
  expired/revoked/disabled sessions fail closed. No inventory preview key needed.
  All adapter responses use Cache-Control: private, no-store, Vary: Cookie and
  X-Robots-Tag: noindex, nofollow. Never embed/cache this response in public SSR
  or catalogue JSON; F2 must request it separately after authentication.

  Browser-safe DTO/options are src/contracts/owner-completion.ts. Counts are
  distinct positive-quantity remaining variants, not copy quantity/free stock;
  listed/reserved copies remain owned. owned_eligible_variants counts finishes,
  owned_targets uses the selected denominator grouping (one per printing by
  default). missing_count uses that same grouping. Eligibility and lowest-price
  estimates both reuse B7 setCompletion; no per-game rules are added.
  missing_estimate is null with MISSING_CURRENT_REFERENCE when any missing
  target lacks a current eligible USD reference. known_missing_subtotal is only
  the priced portion, never a complete estimate when prices are missing. Scope
  includes reference source/type/freshness policy, language and promo/finish mode.
  Production disabled returns null counts/estimate with CATALOGUE_UNAVAILABLE,
  not zero owned. A successful authoritative empty lot read is genuinely zero;
  a database/ownership-read failure returns sanitized503, never zero holdings.
  No owner identifiers, lot identifiers/history, acquisition/cost, finance,
  contact or listing/deal data are serialized. No migration/schema changes.

Simulation-only analysis
  POST /api/analysis accepts only fixture_id,revision,game,name, same-origin JSON.
  There is no prompt, scenario, endpoint, provider or model parameter. Only
  AI_MODE=simulation enables an authored fixture; off/malformed/live config fails
  closed even if credentials are injected. No network/SDK exists in the adapter.
  Five authored fixtures (demo-mtg/demo-pokemon/demo-ga/demo-riftbound/demo-lorcana,
  revision1) use fixed simulated_at=2026-01-01T00:00:00Z and persistent disclaimer.
  Success/cache/failure/off/unavailable all remain labelled simulated. Internal
  deterministic fault scenarios never become public request parameters. Previous
  success is distinct from new failure. Input name is not interpolated into text.
  Live AC-018 remains explicitly DEFERRED/UNVERIFIED.

Execution evidence is in .verification and workspace/handoffs/B7.md, not this
contract. Expected fixture counts in tests are assertions, not execution results.
