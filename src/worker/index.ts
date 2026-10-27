// Standalone worker entry (node dist/worker/index.js).
// B4 registers the auto-transfer.v1 due worker in src/server/deals/worker.ts.
// This process entry remains a stub until B0/B9 resolves the worker module
// graph (NodeNext vs bundler resolution + generated-client/server-only ESM),
// documented in src/worker/transfer/index.ts. See workspace/handoffs/B4.md.
export {};
