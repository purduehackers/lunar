import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { Redis } from "ioredis";
import { createGame, type Connection } from "../src/server/server.js";

const server = http.createServer((_, res) => res.writeHead(426).end("WebSocket required"));
const sockets = new WebSocketServer({ server, maxPayload: 4096, perMessageDeflate: false });
const prefix =
  process.env.VERCEL_ENV === "production"
    ? "lunar:live"
    : "lunar:" + (process.env.LUNAR_ROOM || "dev");
const lease = prefix + ":owner",
  snapshot = prefix + ":snapshot",
  flight = prefix + ":flight";
const clients = new Map<string, WebSocket>();
type Input = { id: string; join?: string; message?: string; leave?: boolean; alive?: string[] };
type Output = {
  to?: string;
  except?: string[];
  text?: string;
  binary?: string;
  close?: number;
  reason?: string;
};

const waiting = new Map<string, NodeJS.Timeout>();
function deliver(event: Output) {
  for (const [id, ws] of clients) {
    if (
      ws.readyState !== WebSocket.OPEN ||
      (event.to && event.to !== id) ||
      event.except?.includes(id)
    )
      continue;
    if (event.to === id) {
      clearTimeout(waiting.get(id));
      waiting.delete(id);
    }
    if (event.close) ws.close(event.close, event.reason);
    else if (ws.bufferedAmount > 524288) ws.terminate();
    else ws.send(event.binary ? Buffer.from(event.binary, "base64") : event.text!);
  }
}
function packet(data: string | ArrayBuffer): Output {
  return typeof data === "string"
    ? { text: data }
    : { binary: Buffer.from(data).toString("base64") };
}

// One active function advances the round. Each lease has its own channels, so
// messages in flight from a previous owner cannot enter the next game.
async function joinRoom() {
  const url = process.env.REDIS_URL;
  if (!url) throw Error("REDIS_URL missing");
  const db = new Redis(url, {
    enableReadyCheck: false,
    retryStrategy: () => null,
    connectTimeout: 5000,
    commandTimeout: 5000,
  });
  const sub = db.duplicate();
  const token = crypto.randomUUID();
  let closed = false,
    busy = false,
    validUntil = 0;
  let tick: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined;
  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(tick);
    clearInterval(heartbeat);
    db.disconnect();
    sub.disconnect();
    room = undefined;
    for (const ws of clients.values()) ws.close(1012, "Reconnecting to game");
  }
  for (const client of [db, sub]) {
    client.on("error", (e) => console.error("Redis connection", e.name));
    client.on("end", stop);
  }
  try {
    const start = Date.now();
    const leader = await db.set(lease, token, "PX", 6000, "NX");
    const owner = leader ? token : await db.get(lease);
    if (!owner) throw Error("Election in progress");
    validUntil = start + 5500;
    const incoming = prefix + ":in:" + owner,
      outgoing = prefix + ":out:" + owner;
    const remote = new Map<string, Connection & { last: number }>();
    function publish(channel: string, data: Input | Output) {
      void db.publish(channel, JSON.stringify(data)).catch(stop);
    }
    function emit(event: Output) {
      if (closed || Date.now() > validUntil) return;
      deliver(event);
      publish(outgoing, event);
    }
    const game = leader
      ? createGame(
          (data, except) => emit({ ...packet(data), except }),
          () => {},
          JSON.parse((await db.get(snapshot)) || "null"),
        )
      : null;
    if (game) {
      const saved = await db.get(flight);
      if (saved) game.resume(JSON.parse(saved));
    }
    function receive(input: Input) {
      if (!game || closed || Date.now() > validUntil) return;
      const { id, join, message, leave, alive } = input;
      if (alive) {
        for (const key of alive) {
          const peer = remote.get(key);
          if (peer) peer.last = Date.now();
        }
      } else if (join !== undefined) {
        if (remote.has(id)) return;
        const peer: Connection & { last: number } = {
          id,
          last: Date.now(),
          send: (data) => emit({ ...packet(data), to: id }),
          close: (close, reason) => emit({ to: id, close, reason }),
        };
        remote.set(id, peer);
        game.onConnect(peer, new URLSearchParams(join));
      } else {
        const peer = remote.get(id);
        if (!peer) return;
        if (leave) {
          remote.delete(id);
          game.onClose(peer);
        } else if (message !== undefined) game.onMessage(peer, message);
      }
    }
    function send(input: Input) {
      if (closed || Date.now() > validUntil) return stop();
      if (game) receive(input);
      else if (input.join !== undefined) {
        void db
          .publish(incoming, JSON.stringify(input))
          .then((count) => {
            if (!count) stop();
          })
          .catch(stop);
      } else publish(incoming, input);
    }
    sub.on("message", (_, raw) => {
      try {
        if (game) receive(JSON.parse(raw));
        else deliver(JSON.parse(raw));
      } catch {
        stop();
      }
    });
    await sub.subscribe(game ? incoming : outgoing);
    if (closed) throw Error("Redis disconnected");
    if (game)
      tick = setInterval(() => {
        if (Date.now() > validUntil) return stop();
        game.step();
      }, 50);
    async function renew() {
      const now = Date.now();
      if (now > validUntil || (!game && clients.size === 0)) return stop();
      if (busy) return;
      busy = true;
      try {
        send({ id: token, alive: [...clients.keys()] });
        if (game) await db.watch(lease);
        if ((await db.get(lease)) !== owner) return stop();
        if (game) {
          for (const [id, p] of remote) if (now - p.last > 7000) receive({ id, leave: true });
          const tx = db.multi().pexpire(lease, 6000);
          const stats = game.stats?.snapshot();
          if (stats)
            tx.set(snapshot, JSON.stringify(stats), "PX", Math.max(1, stats.expiresAt - now));
          else tx.del(snapshot);
          if (game.players.size) tx.set(flight, JSON.stringify(game.checkpoint()), "EX", 30);
          else if (game.stage === 1 && !game.intermissionDeadline) tx.del(flight);
          const idle = !clients.size && !remote.size;
          if (idle) tx.del(lease);
          const result = await tx.exec();
          if (idle || !result || result.some(([err]) => err)) return stop();
        }
        validUntil = now + 5500;
      } catch {
        stop();
      } finally {
        busy = false;
      }
    }
    heartbeat = setInterval(renew, 1000);
    return send;
  } catch (error) {
    stop();
    throw error;
  }
}
let room: ReturnType<typeof joinRoom> | undefined;
sockets.on("connection", (ws, request) => {
  const url = new URL(request.url!, "http://localhost");
  if (url.search.length > 1024 || clients.size >= 320) return ws.close(1008);
  const origin = request.headers.origin;
  if (
    origin &&
    origin !== "https://" + request.headers.host &&
    !/^http:\/\/(localhost|127\.0\.0\.1):4321$/.test(origin)
  )
    return ws.close(1008);
  const id = crypto.randomUUID();
  clients.set(id, ws);
  ws.on("error", () => ws.terminate());
  const pending = (room ??= joinRoom());
  let send: Awaited<typeof pending> | undefined;
  const timeout = setTimeout(() => {
    if (ws.readyState === WebSocket.OPEN) ws.close(1013);
  }, 10000);
  ws.once("close", () => {
    clearTimeout(timeout);
    waiting.delete(id);
    clients.delete(id);
    send?.({ id, leave: true });
  });
  pending
    .then((fn) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      send = fn;
      fn({ id, join: url.search });
      ws.on("message", (data, binary) => {
        if (!binary) fn({ id, message: data.toString() });
      });
    })
    .catch(() => ws.close(1013));
  waiting.set(id, timeout);
});
export default server;
