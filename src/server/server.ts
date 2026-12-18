import { validateDisplayOptions, type DisplayOptions } from "../lib/display-options.js";
export interface Connection {
  id: string;
  send(data: string | ArrayBuffer): void;
  close(code: number, reason: string): void;
}
import { type RGB, type Lander, createDefaultLander } from "../lib/simulation.js";
import { isFlightUpdate, reportedLander, type FlightUpdate } from "../lib/flight-protocol.js";
import {
  type BinaryPlayerEntry,
  type PlayerSnapshot,
  encodeWorldUpdate,
  encodeCrash,
  packFlags,
  hasStateChanged,
} from "../lib/protocol.js";

import { updateCamera, type CameraState, type CameraCommand } from "../lib/camera.js";
import { createSession, restoreSession, type SessionStats } from "../lib/session-stats.js";
import { normalizeName } from "../lib/names.js";
import { SHIP_COLORS } from "../lib/colors.js";
import { getPlaySchedule, type PlaySchedule } from "../lib/play-schedule.js";

const COLORS = SHIP_COLORS.map((ship) => ship.color);

const TERRAIN_REVEAL_MS = 1800;

const SILENT_CLIENT_MS = 15000;
const MAX_PLAYERS = 255; // uint8 slot limit in binary protocol

function randomSeed(): number {
  return Math.floor(Math.random() * 2147483647);
}

type ClientMessage =
  | FlightUpdate
  | { type: "suspend"; authority: string }
  | { type: "options"; sessionId: string; name?: string; options?: Partial<DisplayOptions> }
  | { type: "camera"; command: CameraCommand }
  | { type: "start_session"; name: string }
  | { type: "quit_session"; sessionId: string };

interface PlayerState {
  connection: Connection;
  pilotId: string;
  joinedAt: number;
  name: string;
  lander: Lander;
  authority: string;
  lastSeq: number;
  lastSeenAt: number;
  elapsedMs: number;
  statsFlightBase: number;
  color: RGB;
  score: number;
  slot: number;
}

export function createGame(
  broadcast: (data: string | ArrayBuffer, exclude?: string[]) => void,
  save: (stats: SessionStats | null) => void,
  saved?: SessionStats | null,
) {
  const state = {
    stats: null as ReturnType<typeof createSession> | null,
    displays: new Set<string>(),
    controllers: new Set<string>(),
    camera: { custom: null, followPilotId: null } as CameraState,
    lastStatsSent: 0,
    roundStartedAt: 0,
    playSchedule: null as PlaySchedule | null,
    scheduleKey: "",
    pausedAt: null as number | null,
    seed: randomSeed(),
    roundId: randomSeed(),
    epoch: 0,
    stage: 1,
    colorIndex: 0,
    nextSlot: 0,
    freeSlots: [] as number[],
    players: new Map<string, PlayerState>(),
    // Keep accepted flights for reconnects until the round ends.
    departed: new Map<string, PlayerState>(),
    prevSent: new Map<string, PlayerSnapshot>(),
    revealDeadline: 0,
    endgameDeadline: 0,
    intermissionDeadline: 0,
  };

  function publishCamera(): void {
    broadcast(
      JSON.stringify({
        type: "camera",
        camera: state.camera,
        ships: Array.from(state.players.values(), (p) => ({
          pilotId: p.pilotId,
          name: p.name,
          color: p.color,
        })),
      }),
    );
  }

  function expireSession(): void {
    if (state.stats && Date.now() >= state.stats.state.expiresAt) {
      quitSession();
    }
  }

  function quitSession(): void {
    state.stats = null;
    publishStats();
    syncPlaySchedule();
  }

  function publishStats(): void {
    const stats = state.stats?.snapshot() ?? null;
    broadcast(JSON.stringify({ type: "stats", stats }));
    save(stats);
    state.lastStatsSent = Date.now();
  }

  function startSession(name: string): void {
    if (state.stats) return;
    state.stats = createSession(crypto.randomUUID(), name);
    for (const player of [...state.players.values(), ...state.departed.values()])
      player.statsFlightBase = player.elapsedMs;
    for (const player of state.players.values()) state.stats.join(player.pilotId, player.name);
    publishStats();
    syncPlaySchedule();
  }

  function syncPlaySchedule(now = Date.now()): void {
    const session = state.stats?.state ?? null;
    const key = session ? `${session.id}:${session.name}` : "";
    if (key === state.scheduleKey && (!state.playSchedule || now < state.playSchedule.changesAt))
      return;
    state.scheduleKey = key;
    const next = getPlaySchedule(session, now);
    const wasPaused = state.pausedAt !== null;
    state.playSchedule = next;

    if (next?.phase === "paused" && !wasPaused) {
      state.epoch++;
      state.pausedAt = now;
      for (const player of state.players.values()) {
        player.lander.t = 0;
        player.lander.vr = 0;
      }
      state.prevSent.clear();
    } else if (next?.phase !== "paused" && state.pausedAt !== null) {
      state.epoch++;
      const duration = now - state.pausedAt;
      for (const player of state.players.values()) {
        player.joinedAt += now - Math.max(state.pausedAt, player.joinedAt);
        player.lastSeenAt = now;
      }
      // Landing records and all round deadlines exclude time spent paused.
      if (state.roundStartedAt > 0) {
        const startedAt = session?.startedAt ?? 0;
        state.roundStartedAt =
          Math.max(state.roundStartedAt, startedAt) + now - Math.max(state.pausedAt, startedAt);
      }
      if (state.revealDeadline > 0) state.revealDeadline += duration;
      if (state.endgameDeadline > 0) state.endgameDeadline += duration;
      if (state.intermissionDeadline > 0) state.intermissionDeadline += duration;
      state.pausedAt = null;
    }

    broadcast(JSON.stringify({ type: "play_schedule", schedule: next, epoch: state.epoch }));
    if (wasPaused && state.pausedAt === null) {
      if (state.stage === 1 && !state.intermissionDeadline && state.players.size > 0)
        beginNewRound();
      else checkEndgame();
    }
  }

  function allocSlot(): number {
    if (state.freeSlots.length > 0) return state.freeSlots.pop()!;
    if (state.nextSlot >= MAX_PLAYERS) return -1;
    return state.nextSlot++;
  }

  function step() {
    expireSession();
    syncPlaySchedule();
    if (state.pausedAt !== null) return;
    // Handle intermission → new round transition (can happen while tick is stopped)
    if (state.intermissionDeadline > 0 && Date.now() >= state.intermissionDeadline) {
      state.intermissionDeadline = 0;
      beginNewRound();
      return;
    }

    if (!state.players.size || state.stage === 1) return;
    if (state.stage === 2) {
      if (Date.now() >= state.revealDeadline) {
        state.stage = 0;
        state.roundStartedAt = Date.now();
        state.revealDeadline = 0;
        for (const player of state.players.values()) player.lastSeenAt = Date.now();
        broadcast(JSON.stringify({ type: "stage", stage: 0, roundId: state.roundId }));
      } else {
        return;
      }
    }

    // Handle endgame countdown
    if (state.endgameDeadline > 0 && Date.now() >= state.endgameDeadline) {
      state.endgameDeadline = 0;
      enterIntermission();
      return;
    }

    tick();
    if (state.stats && Date.now() - state.lastStatsSent >= 1000) publishStats();
  }

  function tick(): void {
    if (state.pausedAt !== null || state.stage !== 0 || state.players.size === 0) return;

    // A suspended browser cannot simulate. Remove its active ship without
    // inventing a crash, even if the underlying socket never delivers a close.
    for (const ps of state.players.values()) {
      if (ps.lander.a !== 0 || Date.now() - ps.lastSeenAt < SILENT_CLIENT_MS) continue;
      onClose(ps.connection);
      try {
        ps.connection.close(4002, "Flight suspended; reconnect to resume");
      } catch {
        /* Already closed. */
      }
    }

    // Broadcast world snapshot (binary, delta-compressed)
    const entries: BinaryPlayerEntry[] = [];
    for (const [id, ps] of state.players) {
      const curr: PlayerSnapshot = {
        x: ps.lander.x,
        y: ps.lander.y,
        r: ps.lander.r,
        vx: ps.lander.vx,
        vy: ps.lander.vy,
        vr: ps.lander.vr,
        t: ps.lander.t,
        a: ps.lander.a,
        fuel: Math.floor(ps.lander.fuel),
        score: ps.score,
      };

      const prev = state.prevSent.get(id);
      if (prev && !hasStateChanged(prev, curr)) continue;

      state.prevSent.set(id, curr);
      entries.push({
        slot: ps.slot,
        flags: packFlags(ps.lander.t, ps.lander.a),
        x: ps.lander.x,
        y: ps.lander.y,
        r: ps.lander.r,
        vx: ps.lander.vx,
        vy: ps.lander.vy,
        vr: ps.lander.vr,
        fuel: Math.floor(ps.lander.fuel),
        score: ps.score,
      });
    }

    if (entries.length > 0) {
      broadcast(encodeWorldUpdate(state.roundId, entries));
    }
    checkEndgame();
  }

  // ── Connection Lifecycle ─────────────────────────────────────

  function onConnect(connection: Connection, query: URLSearchParams): void {
    expireSession();
    syncPlaySchedule();

    const controller = query.get("mode") === "camera";
    const spectator = query.get("mode") === "display" || controller;
    if (controller) state.controllers.add(connection.id);
    if (spectator && !controller) state.displays.add(connection.id);
    const name = normalizeName(query.get("name")) || "Pilot";
    const requestedId = query.get("pilotId") ?? "";
    const pilotId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      requestedId,
    )
      ? requestedId
      : connection.id;
    // A browser UUID owns one active ship. Transfer it before closing its old socket,
    // so delayed close/error callbacks cannot delete the replacement connection.
    let transferredSlot: number | undefined;
    let previous: PlayerState | undefined = spectator ? undefined : state.departed.get(pilotId);
    if (!spectator) state.departed.delete(pilotId);
    if (!spectator) {
      for (const [id, player] of state.players) {
        if (player.pilotId !== pilotId && id !== connection.id) continue;
        if (previous && state.players.has(previous.connection.id) && previous.slot !== player.slot)
          state.freeSlots.push(previous.slot);
        previous = player;
        transferredSlot = player.slot;
        state.players.delete(id);
        state.prevSent.delete(id);
        state.stats?.leave(player.pilotId);
        broadcast(JSON.stringify({ type: "player_leave", id }));
        if (player.connection !== connection) {
          try {
            player.connection.send(JSON.stringify({ type: "superseded" }));
            player.connection.close(4001, "Ship opened in another tab");
          } catch {
            /* The previous socket may already be disconnected. */
          }
        }
      }
    }
    const color: RGB =
      previous?.color ?? (spectator ? [255, 255, 255] : COLORS[state.colorIndex % COLORS.length]);
    if (!spectator && !previous) state.colorIndex++;
    const slot = spectator ? -1 : (transferredSlot ?? allocSlot());

    if (!spectator && slot === -1) {
      connection.close(4000, "Server full");
      return;
    }

    // Transition from waiting → playing before building init payload
    const wasWaiting =
      !spectator && state.stage === 1 && !state.intermissionDeadline && state.pausedAt === null;
    if (wasWaiting) resetRound();
    // Register the new player before building the init payload
    if (!spectator)
      state.players.set(connection.id, {
        connection,
        name,
        pilotId,
        joinedAt: previous?.joinedAt ?? Date.now(),
        lander: !wasWaiting && previous ? previous.lander : createDefaultLander(color),
        authority: crypto.randomUUID(),
        lastSeq: -1,
        lastSeenAt: Date.now(),
        elapsedMs: !wasWaiting ? (previous?.elapsedMs ?? 0) : 0,
        statsFlightBase: !wasWaiting ? (previous?.statsFlightBase ?? 0) : 0,
        color,
        score: previous?.score ?? 0,
        slot,
      });

    if (!spectator) {
      state.stats?.join(pilotId, name);
      publishStats();
    }

    // Build current player states for init (exclude self)
    const playersInit = Object.fromEntries(
      Array.from(state.players)
        .filter(([id]) => id !== connection.id)
        .map(([id, p]) => [
          id,
          {
            ...p.lander,
            score: p.score,
            color: p.color,
            slot: p.slot,
            pilotId: p.pilotId,
            name: p.name,
          },
        ]),
    );
    // Send init with correct seed/stage (after potential round transition)
    connection.send(
      JSON.stringify({
        type: "init",
        id: connection.id,
        name,
        color,
        slot,
        seed: state.seed,
        roundId: state.roundId,
        epoch: state.epoch,
        authority: spectator ? null : state.players.get(connection.id)!.authority,
        endgameMs: Math.max(0, state.endgameDeadline - (state.pausedAt ?? Date.now())),
        stage: state.stage,
        revealMs: Math.max(0, state.revealDeadline - (state.pausedAt ?? Date.now())),
        players: playersInit,
        camera: state.camera,
        self: spectator
          ? null
          : {
              lander: state.players.get(connection.id)!.lander,
              score: state.players.get(connection.id)!.score,
              elapsedMs: state.players.get(connection.id)!.elapsedMs,
            },
        stats: state.stats?.snapshot() ?? null,
        playSchedule: state.playSchedule ? { ...state.playSchedule, serverNow: Date.now() } : null,
      }),
    );

    if (!spectator)
      broadcast(
        JSON.stringify({
          type: "player_join",
          id: connection.id,
          pilotId,
          name,
          color,
          slot,
          lander: state.players.get(connection.id)!.lander,
        }),
        [connection.id],
      );

    if (wasWaiting) {
      // Notify existing players about the new round (new player already has correct data)
      broadcast(
        JSON.stringify({
          type: "new_round",
          roundId: state.roundId,
          seed: state.seed,
          revealMs: TERRAIN_REVEAL_MS,
        }),
        [connection.id],
      );
    }

    publishCamera();
    if (!spectator) {
      checkEndgame();
    }
  }

  function onMessage(connection: Connection, message: string | ArrayBuffer): void {
    if (typeof message !== "string" || message.length > 4096) return;

    let data: ClientMessage;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    expireSession();
    syncPlaySchedule();
    if (data.type === "options") {
      if (
        !state.displays.has(connection.id) ||
        !state.stats ||
        state.stats.state.id !== data.sessionId
      )
        return;
      if (data.name !== undefined) {
        const name = normalizeName(data.name);
        if (name) state.stats.state.name = name;
      }
      if (data.options && typeof data.options === "object")
        state.stats.state.options = validateDisplayOptions(state.stats.state.options, data.options);
      publishStats();
      syncPlaySchedule();
      return;
    }
    if (data.type === "camera") {
      if (
        !state.controllers.has(connection.id) ||
        !data.command ||
        typeof data.command !== "object"
      )
        return;
      state.camera = updateCamera(
        state.camera,
        data.command,
        Array.from(state.players.values(), (p) => p.pilotId),
      );
      publishCamera();
      return;
    }
    if (data.type === "quit_session") {
      if (state.displays.has(connection.id) && state.stats?.state.id === data.sessionId) {
        quitSession();
      }
      return;
    }
    if (data.type === "start_session") {
      if (!state.displays.has(connection.id)) return;
      const name = normalizeName(data.name);
      if (name) startSession(name);
      // Return the winning session when two displays submit at once.
      connection.send(JSON.stringify({ type: "stats", stats: state.stats?.snapshot() ?? null }));
      return;
    }
    const ps = state.players.get(connection.id);
    if (!ps || ps.connection !== connection || data.authority !== ps.authority) return;
    if (data.type === "suspend") {
      onClose(connection);
      connection.close(4002, "Flight suspended");
      return;
    }
    if (
      !isFlightUpdate(data) ||
      data.roundId !== state.roundId ||
      data.epoch !== state.epoch ||
      state.pausedAt !== null ||
      state.stage !== 0 ||
      data.seq <= ps.lastSeq ||
      data.elapsedMs < ps.elapsedMs
    )
      return;

    ps.lastSeq = data.seq;
    ps.lastSeenAt = Date.now();
    if (ps.lander.a === 0) {
      Object.assign(ps.lander, reportedLander({ ...data.lander, color: ps.color }));
      ps.elapsedMs = data.elapsedMs;
      if (data.result) {
        ps.lander.t = 0;
        ps.lander.vr = 0;
        ps.score += data.result.points;
        state.stats?.outcome(
          ps.pilotId,
          data.lander.a === 1,
          Math.max(0, ps.elapsedMs - ps.statsFlightBase),
        );
        publishStats();
        if (data.lander.a === 2)
          broadcast(encodeCrash(state.roundId, ps.slot, ps.lander.x, ps.lander.y, ps.color));
        checkEndgame();
      }
    }
    // Results are terminal for this pilot/round, including across reconnects.
    // Repeated reports get an ack but never award points or stats again.
    if (ps.lander.a !== 0)
      connection.send(
        JSON.stringify({
          type: "result_ack",
          roundId: state.roundId,
          authority: ps.authority,
          score: ps.score,
        }),
      );
  }

  function onClose(connection: Connection): void {
    state.displays.delete(connection.id);
    state.controllers.delete(connection.id);
    expireSession();
    const ps = state.players.get(connection.id);
    if (!ps || ps.connection !== connection) return;
    state.stats?.leave(ps.pilotId);
    publishStats();
    state.freeSlots.push(ps.slot);
    state.players.delete(connection.id);
    state.departed.set(ps.pilotId, ps);
    if (state.camera.followPilotId === ps.pilotId)
      state.camera = { ...state.camera, followPilotId: null };
    publishCamera();
    state.prevSent.delete(connection.id);
    broadcast(JSON.stringify({ type: "player_leave", id: connection.id }));

    if (state.players.size === 0) {
      state.stage = 1;
      state.revealDeadline = 0;
      broadcast(JSON.stringify({ type: "stage", stage: 1, roundId: state.roundId }));

      state.endgameDeadline = 0;
      state.intermissionDeadline = 0;
    } else {
      checkEndgame();
    }
  }

  function onError(connection: Connection): void {
    onClose(connection);
    try {
      connection.close(1011, "Connection error");
    } catch {
      /* Already closed. */
    }
  }

  // ── Endgame / Round Logic ────────────────────────────────────

  function checkEndgame(): void {
    if (state.pausedAt !== null || state.stage !== 0 || state.players.size === 0) return;

    const allDone = [...state.players.values()].every((ps) => ps.lander.a !== 0);

    if (allDone && state.endgameDeadline === 0) {
      state.endgameDeadline = Date.now() + 6000;
      broadcast(JSON.stringify({ type: "endgame_start", roundId: state.roundId }));
    } else if (!allDone && state.endgameDeadline > 0) {
      state.endgameDeadline = 0;
      broadcast(JSON.stringify({ type: "endgame_cancel", roundId: state.roundId }));
    }
  }

  function enterIntermission(): void {
    state.stage = 1;

    broadcast(JSON.stringify({ type: "stage", stage: 1, roundId: state.roundId }));

    // Schedule new round after 4s intermission
    state.intermissionDeadline = Date.now() + 4000;
  }

  function resetRound() {
    state.seed = randomSeed();
    state.stage = 2;
    state.revealDeadline = Date.now() + TERRAIN_REVEAL_MS;
    state.roundId = (state.roundId + 1) >>> 0;
    state.departed.clear();
    state.intermissionDeadline = 0;
    state.endgameDeadline = 0;
    state.prevSent.clear();

    // Reset all connected players (preserve score across rounds)
    for (const [, ps] of state.players) {
      ps.lander = createDefaultLander(ps.color);
      ps.elapsedMs = 0;
      ps.statsFlightBase = 0;
      ps.lastSeq = -1;
      ps.lastSeenAt = Date.now();
    }
  }
  function beginNewRound() {
    resetRound();
    broadcast(
      JSON.stringify({
        type: "new_round",
        roundId: state.roundId,
        seed: state.seed,
        revealMs: TERRAIN_REVEAL_MS,
      }),
    );
  }
  if (saved?.name && saved.expiresAt > Date.now()) {
    state.stats = restoreSession(saved);
    syncPlaySchedule();
  }
  // Only plain data crosses a function handoff. Rejoining pilots get fresh
  // socket IDs, slots and authority tokens before sending flight updates.
  function checkpoint() {
    const {
      seed,
      roundId,
      stage,
      epoch,
      roundStartedAt,
      revealDeadline,
      endgameDeadline,
      intermissionDeadline,
      camera,
      colorIndex,
      pausedAt,
    } = state;
    const flights = [...state.departed.values(), ...state.players.values()].map(
      ({ connection, authority, ...flight }) => flight,
    );
    return {
      seed,
      roundId,
      stage,
      epoch,
      roundStartedAt,
      revealDeadline,
      endgameDeadline,
      intermissionDeadline,
      camera,
      colorIndex,
      pausedAt,
      flights,
    };
  }
  function resume({ flights, ...round }: ReturnType<typeof checkpoint>) {
    Object.assign(state, round);
    for (const flight of flights) {
      state.departed.set(flight.pilotId, {
        ...flight,
        authority: "",
        connection: { id: "", send() {}, close() {} },
      });
    }
    state.scheduleKey = "restoring";
    syncPlaySchedule();
  }
  return Object.assign(state, {
    checkpoint,
    resume,
    onConnect,
    onMessage,
    onClose,
    onError,
    step,
    tick,
    beginNewRound,
  });
}
