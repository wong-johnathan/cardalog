import { createServer, connect, type Socket } from "node:net";
import { BackendFrames, isCommitAck } from "./pg-frames";

// Transparent PostgreSQL wire proxy. Auth, queries, transactions and COMMIT all run
// on the actual disposable server. Only one server COMMIT acknowledgement is dropped.
export async function commitAckProxy(target: string, onDroppedCommit?: () => Promise<void>) {
  const url = new URL(target); const sockets = new Set<Socket>(); let armed = false; let dropped = 0;
  let connections = 0; let unavailable = false; let blockAfterDrop = false;
  if (url.searchParams.has("sslmode") && url.searchParams.get("sslmode") !== "disable") throw new Error("Test proxy requires plaintext PostgreSQL");
  const upstreamPort = Number(url.port); const upstreamHost = url.hostname;
  const server = createServer((downstream) => {
    if (unavailable || ++connections > 16) { downstream.destroy(); return; }
    const upstream = connect(upstreamPort,upstreamHost); sockets.add(downstream); sockets.add(upstream);
    downstream.setTimeout(20000); upstream.setTimeout(20000);
    const frames = new BackendFrames();
    downstream.on("data", (chunk) => upstream.write(chunk));
    upstream.on("data", async (chunk: Buffer) => {
      try {
        for (const frame of frames.push(chunk)) {
          if (armed && isCommitAck(frame)) {
            armed = false; dropped++; unavailable = blockAfterDrop;
            await onDroppedCommit?.();
            downstream.destroy(); upstream.destroy(); return;
          }
          downstream.write(frame);
        }
      } catch { downstream.destroy(); upstream.destroy(); }
    });
    const cleanup = () => { downstream.destroy(); upstream.destroy(); sockets.delete(downstream); sockets.delete(upstream); };
    downstream.on("error",cleanup); upstream.on("error",cleanup); downstream.on("close",cleanup); upstream.on("close",cleanup);
    downstream.on("timeout",cleanup); upstream.on("timeout",cleanup);
  });
  await new Promise<void>((resolve,reject) => { server.once("error",reject); server.listen(0,"127.0.0.1",resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("proxy port required");
  const downstreamUrl = new URL(target); downstreamUrl.host = `127.0.0.1:${address.port}`;
  return { url: downstreamUrl.toString(), arm: (blockRecovery = false) => { armed = true; blockAfterDrop = blockRecovery; }, dropped: () => dropped,
    connections: () => connections, restore: () => { unavailable = false; },
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve,reject) => server.close((e) => e ? reject(e) : resolve())); } };
}
