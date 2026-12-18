import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createGame, type Connection } from "./server";

const peers = new Set<Connection>();
const file = process.env.SESSION_FILE || "session.json";
const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
const game = createGame(
  (data, exclude) => {
    for (const peer of peers) if (!exclude?.includes(peer.id)) peer.send(data);
  },
  (stats) => {
    try {
      writeFileSync(file + ".tmp", JSON.stringify(stats), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    } catch (error) {
      console.error("Could not save session", error);
    }
  },
  saved,
);

setInterval(() => game.step(), 50);
type Peer = { query: URLSearchParams; connection?: Connection };
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT || 4322),
  fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname !== "/parties/game-server/main") return new Response(null, { status: 404 });
    const origin = request.headers.get("origin");
    if (
      origin &&
      ![
        "http://localhost:4321",
        "http://127.0.0.1:4321",
        "https://lunar.purduehackers.com",
        process.env.GAME_ORIGIN,
      ].includes(origin)
    )
      return new Response(null, { status: 403 });
    if (peers.size >= 320) return new Response(null, { status: 503 });
    if (!server.upgrade(request, { data: { query: url.searchParams } }))
      return new Response(null, { status: 426 });
  },
  websocket: {
    data: {} as Peer,
    maxPayloadLength: 4096,
    idleTimeout: 90,
    closeOnBackpressureLimit: true,
    backpressureLimit: 512 * 1024,
    open(ws) {
      const connection: Connection = {
        id: crypto.randomUUID(),
        send: (data) => {
          ws.send(data);
        },
        close: (code, reason) => ws.close(code, reason),
      };
      ws.data.connection = connection;
      game.onConnect(connection, ws.data.query);
      peers.add(connection);
    },
    message(ws, message) {
      if (typeof message === "string") game.onMessage(ws.data.connection!, message);
    },
    close(ws) {
      const peer = ws.data.connection;
      if (peer && peers.delete(peer)) game.onClose(peer);
    },
  },
});
