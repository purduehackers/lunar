// Use a local disposable Redis database and two independent function processes.
import { spawn } from "node:child_process";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
const url = new URL(process.env.REDIS_URL);
assert(["127.0.0.1", "localhost"].includes(url.hostname));
const room = crypto.randomUUID(),
  pilotId = crypto.randomUUID();
function start(port) {
  return spawn(process.execPath, ["--import", "tsx", "tests/dev-server.ts"], {
    stdio: "inherit",
    env: { ...process.env, PORT: String(port), LUNAR_ROOM: room, VERCEL_ENV: "development" },
  });
}
const first = start(14325),
  second = start(14326);
const sockets = [];
async function connect(port, query) {
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/api/ws?" + query);
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Missing init")), 5000);
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const msg = JSON.parse(e.data);
      if (msg.type === "init") {
        clearTimeout(timer);
        resolve({ ws, ...msg });
      }
    };
    ws.onerror = () => reject(Error("Connection failed"));
  });
}
try {
  await delay(1100);
  const display = await connect(14325, "mode=display");
  display.ws.send(JSON.stringify({ type: "start_session", name: "Failover" }));
  const player = await connect(14326, "pilotId=" + pilotId);
  await delay(2150);
  player.ws.send(
    JSON.stringify({
      type: "state",
      roundId: player.roundId,
      epoch: player.epoch,
      authority: player.authority,
      seq: 1,
      lander: { ...player.self.lander, x: 917 },
      elapsedMs: 1000,
      result: null,
    }),
  );
  await delay(1400);
  const closed = once(player.ws, "close", { signal: AbortSignal.timeout(10000) });
  first.kill("SIGKILL");
  await closed;
  const fresh = await connect(14326, "pilotId=" + pilotId);
  assert.equal(fresh.roundId, player.roundId);
  assert.equal(fresh.stats.name, "Failover");
  assert.equal(fresh.self.lander.x, 917);
  assert.notEqual(fresh.authority, player.authority);
  console.log("Flight and stats recovered on a second instance after forced shutdown");
} finally {
  for (const ws of sockets) ws.close();
  first.kill();
  second.kill();
}
