# Frozen routine-body provisioning contract

`function-body-contract.json` binds the 55 actually installed application, guard,
and job routines produced by migrations 001–015 at base
`e3732033b056e7d7d11e8a60fe9a5b1c94218305` on PostgreSQL 17.6 (170006).
It was captured from an unchanged disposable installation before the deliberate
same-signature `enter_cost_v1` replacement in the continuation009 red test.
The normal `function-body-drift.test.ts` compares a new installation with the
frozen file, not the other way around.

The keys contain namespace category and exact input types. Values bind normalized
`prosrc` SHA-256, return type, language, routine kind, strictness, leakproof flag,
and parallel classification. Installation-specific application/guard/job schema
names are replaced by fixed placeholders. Owner, volatility, definer status,
search path, EXECUTE ACL, column rights, trigger binding and object inventory
remain independently checked by the existing provisioners. The hash is not a
replacement for those checks and is not an authentication capability.

All three migrator-side provisioners check known bodies before transferring
ownership/grants. A same-signature body replacement previously passed the
structural/ACL inventory; now it fails `FUNCTION_BODY_DRIFT` and rolls the
provisioning transaction back. Unknown routines/overloads retain their existing
inventory error classification. Runtime receives no new rights or entry API.
No migration bytes or domain recipes change.

When a later approved migration intentionally changes a routine, the schema
owner must review and explicitly update the corresponding frozen definition
alongside its tests. Never learn a replacement baseline from an unverified live
target to make drift pass. This is local provisioning fail-closed evidence,
not B9 production startup, cutover, restore, or independent QA acceptance.

The all-signature test makes a harmless body-comment edit and restores each
routine transactionally to prove every hash key participates. The separate
same-signature test replaces executable behavior while retaining the signature,
owner/ACL/path/security metadata, proving the actual semantic omission.
