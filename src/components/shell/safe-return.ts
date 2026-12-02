// Internal navigation only. Never pass a private return destination to Google.
// The only allowed query parameter is the public game selector on a fixed
// workspace section. All action drafts, other query/fragment fields, encoded
// paths, protocol-relative URLs and backslashes are deliberately excluded.
import { isGameCode } from "../../games";

export function safeReturn(raw:string|undefined):string {
  if(!raw || /[\s\p{Cc}]/u.test(raw) || raw.includes('\\') || raw.includes('%') || raw.includes('#'))return '/catalogue';
  const scoped = /^\/(catalogue|collection|marketplace|sets|prices\/movers)\?game=([A-Z]+)$/.exec(raw);
  if(scoped && isGameCode(scoped[2]))return raw;
  if(raw.includes('?'))return '/catalogue';
  if(/^\/(catalogue|collection|marketplace|messages|account|listings)$/.test(raw))return raw;
  if(/^\/(cards|sets)\/[a-zA-Z0-9_-]{1,128}$/.test(raw))return raw;
  return '/catalogue';
}
