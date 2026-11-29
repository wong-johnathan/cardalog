// Mailpit's message detail API exposes the decoded plain-text MIME part as Text.
export function mailToken(text) {
  const lines = typeof text === 'string' ? text.replace(/\r\n/g, '\n').split('\n') : [];
  // Auth tokens are exactly 32 random bytes encoded as lowercase hex. Accept
  // only standalone lines, and fail closed on multiple candidates.
  const candidates = lines.filter(line => /^[a-f0-9]{64}$/.test(line));
  if (candidates.length !== 1) throw new Error('SMTP message missing or ambiguous opaque token');
  return candidates[0];
}
