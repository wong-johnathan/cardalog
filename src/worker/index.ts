// Jobs are implemented by serialized domain cards, not silently skipped here.
console.error("BLOCKED: no worker jobs registered yet (B4/B7/B8/B9). No work performed.");
process.exitCode = 2;
