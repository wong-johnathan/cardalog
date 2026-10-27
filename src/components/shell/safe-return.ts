// Internal navigation only. Never pass a private return destination to Google.
// Queries/fragments, protocol-relative URLs, encoded paths and backslashes are
// deliberately excluded; sensitive form inputs never become navigation state.
export function safeReturn(raw:string|undefined):string {
  if(!raw || raw.includes('\\') || raw.includes('%') || raw.includes('?') || raw.includes('#'))return '/catalogue';
  if(/^\/(catalogue|collection|marketplace|messages|account|listings)$/.test(raw))return raw;
  if(/^\/(cards|sets)\/[a-zA-Z0-9_-]{1,128}$/.test(raw))return raw;
  return '/catalogue';
}
