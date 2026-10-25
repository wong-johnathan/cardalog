import { createServer, connect, type Socket } from "node:net";

// Transparent PostgreSQL wire proxy. Auth, queries, transactions and COMMIT all run
// on the actual disposable server. Only one server COMMIT acknowledgement is dropped.
export async function commitAckProxy(target: string) {
  const url = new URL(target); const sockets = new Set<Socket>(); let armed = false; let dropped = 0;
  const server = createServer((downstream) => {
    const upstream = connect(Number(url.port),url.hostname); sockets.add(downstream); sockets.add(upstream);
    downstream.on("data", (chunk) => upstream.write(chunk));
    upstream.on("data", (chunk: Buffer) => {
      if (armed && chunk.includes(Buffer.from("COMMIT\0"))) {
        armed = false; dropped++; downstream.destroy(); upstream.destroy();
      } else downstream.write(chunk);
    });
    const cleanup = () => { downstream.destroy(); upstream.destroy(); sockets.delete(downstream); sockets.delete(upstream); };
    downstream.on("error",cleanup); upstream.on("error",cleanup); downstream.on("close",cleanup); upstream.on("close",cleanup);
  });
  await new Promise<void>((resolve,reject) => { server.once("error",reject); server.listen(0,"127.0.0.1",resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("proxy port required");
  url.host = `127.0.0.1:${address.port}`;
  return { url: url.toString(), arm: () => { armed = true; }, dropped: () => dropped,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve,reject) => server.close((e) => e ? reject(e) : resolve())); } };
}
