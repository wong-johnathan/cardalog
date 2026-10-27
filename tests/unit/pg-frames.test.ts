import { expect, it } from "vitest";
import { BackendFrames, isCommitAck } from "../db/transactions/pg-frames";
function frame(type: string, value: string) {
  const body = Buffer.from(value); const result = Buffer.alloc(5 + body.length);
  result[0] = type.charCodeAt(0); result.writeInt32BE(4 + body.length,1); body.copy(result,5); return result;
}
it("identifies only the complete CommandComplete COMMIT tag across every TCP split", () => {
  const commit = frame("C","COMMIT\0"); const ready = frame("Z","I");
  const data = Buffer.concat([frame("D","COMMIT\0"),commit,ready]);
  for (let split=0; split<=data.length; split++) {
    const decoder = new BackendFrames();
    const frames = [...decoder.push(data.subarray(0,split)), ...decoder.push(data.subarray(split))];
    expect(frames).toHaveLength(3);
    expect(frames.map(isCommitAck)).toEqual([false,true,false]);
  }
});
it("buffers one-byte chunks and rejects invalid/oversized frame lengths", () => {
  const decoder = new BackendFrames(); const commit = frame("C","COMMIT\0");
  const frames = [...commit].flatMap((byte) => decoder.push(Buffer.from([byte])));
  expect(frames).toEqual([commit]);
  for (const length of [0,3,-1,1024*1024+1]) {
    const header = Buffer.alloc(5); header[0]=0x43; header.writeInt32BE(length,1);
    expect(() => new BackendFrames().push(header)).toThrow();
  }
});
