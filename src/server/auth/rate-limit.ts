import 'server-only';
// Single-process PoC budget, deliberately global (no trust in forwarded IPs).
// Restart resets it; multi-replica/distributed abuse defence is NOT claimed.
let windowStart=0;
let count=0;
export function allowPocAuthAttempt(now=Date.now()): boolean {
  if(process.env.POC_AUTH_RATE_LIMIT!=='true') return true;
  if(now-windowStart>=60_000 || now<windowStart) {windowStart=now;count=0;}
  return ++count<=30;
}
