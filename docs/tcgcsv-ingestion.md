# Cardalog TCGCSV ingestion

This is an explicitly opted-in, private self-hosted source. Cardalog remains
one Next.js application image, one background worker and one PostgreSQL
database. `lorcana_management` is not changed.

## Source approval and scope

[TCGCSV's usage guidelines](https://tcgcsv.com/docs) and [FAQ](https://tcgcsv.com/faq)
describe backend caching, daily snapshot checks, and an identifying User-Agent.
TCGCSV's own usage permission does not automatically alter upstream
[TCGplayer terms](https://help.tcgplayer.com/hc/en-us/articles/360061115874-TCGplayer-API-Terms-Conditions).
Only enable games for which the operator has confirmed private local storage
and usage permission. Configure an actual short evidence reference, never
a permission-document body, a credential, or private personal information.

- Real ingestion uses only whitelisted **factual market product metadata** and
  finish-level USD market prices. The adapter is not a publisher rules-text or
  artwork importer.
- The market listing catalogue may miss cards, treatments, regions, sealed
  versus singles distinctions, promo variants, release dates or game-specific
  attributes. We do not claim a publisher-complete catalogue.
- English physical singles are the initial scope. Reject ambiguous products,
  unknown or conflicting finishes, unsupported products, and unmatched prices
  rather than pretending they are valid.
- Provider observations are not a completed-sale guarantee or a condition-
  specific grading estimate. No currency conversion or guessed fallback.

## Enable a fresh private installation

```sh
node scripts/poc/setup.mjs --tcgcsv --approval-ref "your confirmed private-use permission reference"
docker compose pull
docker compose up -d --no-build --pull never --wait --wait-timeout 240
```

The default Compose file pulls the published Docker Hub image; no application build is needed. No TCGCSV API key is needed. The command generates persistent secrets only
when `.env` is absent, and enables the four games by default. The approval
reference is kept in local admin configuration and is not disclosed by the
web/worker status surface. Do not expose this private PoC publicly.

The per-game category IDs from the provider's
[categories endpoint](https://tcgcsv.com/tcgplayer/categories):

| Game | Category |
| --- | ---: |
| MTG | 1 |
| Pokémon | 3 |
| Lorcana | 71 |
| Riftbound | 89 |

Use one or more exact enabled codes (comma-separated) in the existing local
`.env`, before admin initialization. The default with no explicit decision
is an empty list, and the demo and approved TCGCSV ingestion modes are mutually
exclusive.

For existing installations, follow the [stopped-writer upgrade and revocation
procedure](poc/README.md). Never regenerate existing secrets or erase volumes
to enable a provider.

## Mapping and synchronization

```
last-updated.txt
      ↓
independent game checkpoints
      ↓
category groups → group products + group prices
      ↓
factual normalization, exact product + finish join
      ↓
approved-source guarded page admission (≤100 variants)
      ↓
Card → Printing → Variant → immutable PricePoint observations
```

The initial mapping treats each market product as its own card/printing
identity, to prevent collisions between distinct cards that happen to
share names. Product IDs and group IDs are kept as stable source identifiers;
no name-only cross-provider grouping or reprint inference. Set identity is
based on the provider group, not a display label. Market variants are keyed
by product and normalized finish; prices never migrate across finishes,
games or ambiguous listings. The forward-only migration preserves existing
UUIDs, lots, listings, receipts and historical fixture rows.

The worker checks the provider's published timestamp periodically, respects
request spacing and data schema boundaries, resumes the checkpoint after a
restart, and skips a completed snapshot. Only a real changed provider date
produces new market observations; historical prices accumulate from the first
successful import. A missing quote stays null, not zero. The worker runs
each game independently, with failures isolated and retries bounded.

## Monitor

Open [Data management](http://localhost:3000/data). This is a read-only
overview of imported printings/finishes, last known source quote timestamp,
checkpoint status, accepted rows and quarantined rows. Rows accepted are
cumulative admission observations, not distinct card counts.

The worker starts automatically after admin provisioning. To request a new
check from the local operator's Docker host:

```sh
docker compose restart worker
docker compose logs --tail 80 worker
```

A restart never resets the source checkpoint or creates a duplicate snapshot.
Do not repeatedly restart to circumvent provider limits. API failures do not
erase the last good data. The source update may take time to become available,
and the first full catalogue can span hundreds of groups. Web startup is
independent of import completion.

## Deferred work

Optional separately approved MTG full-card imagery is documented in [Artwork](artwork.md). It does not use TCGCSV image URLs or modify price ingestion.

Official publisher rules text, additional artwork providers, historical archive backfill,
unambiguous reprint linkage, multilingual catalogue coverage and fully
condition-specific price feeds require independent source authorization and
mapping. Existing deal-expiry and account-deletion cleanup remain out of scope
for the private deployment.
