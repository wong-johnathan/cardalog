// Due-transfer worker (auto-transfer.v1) functional logic lives in
// src/server/deals/worker.ts (runDueTransfers) so it runs through the guarded
// kernel under the server bundler module graph and is exercised by the DB suite.
//
// The standalone `node dist/worker/index.js` process (tsconfig.worker.json,
// NodeNext) cannot import src/server today: src/server uses bundler-style
// extension-less relative imports while the worker build requires `.js`
// extensions, and the generated Prisma client plus the `server-only` marker
// package do not resolve under plain Node ESM. That process build/run wiring is
// B0/B9 deployment infrastructure, not this card's due-worker logic.
export {};
