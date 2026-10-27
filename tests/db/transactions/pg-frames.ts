// PostgreSQL backend messages: one type byte, then int32 length including itself.
// No SQL, auth payloads, or parameter values are retained in diagnostics.
export class BackendFrames {
  private pending: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): Buffer[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const frames: Buffer[] = [];
    while (this.pending.length >= 5) {
      const length = this.pending.readInt32BE(1);
      if (length < 4 || length > 1024 * 1024) throw new Error("Invalid or oversized PostgreSQL backend frame");
      if (this.pending.length < length + 1) break;
      frames.push(this.pending.subarray(0, length + 1));
      this.pending = this.pending.subarray(length + 1);
    }
    if (this.pending.length > 1024 * 1024) throw new Error("PostgreSQL frame buffer limit");
    return frames;
  }
}
export function isCommitAck(frame: Buffer) {
  return frame[0] === 0x43 && frame.subarray(5).equals(Buffer.from("COMMIT\0"));
}
