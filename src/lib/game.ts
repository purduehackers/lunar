import { createDisplaySettings } from "./display-settings-screen";
import type { CameraState } from "./camera";
import { createStatsScreen } from "./stats-screen";
import type { SessionStats } from "./session-stats";
import type { PlaySchedule } from "./play-schedule";
import { createPlayScheduleScreen } from "./play-schedule-screen";
import ReconnectingWebSocket from "partysocket/ws";
import { LocalFlight, FLIGHT_TICK_MS, MAX_FRAME_GAP_MS } from "./flight";
import { reportedLander } from "./flight-protocol";
import { RemoteLander } from "./remote-lander";
import { normalizeName } from "./names";
import { approachBounds, cameraGroups, displayViewports, wrappedDistance } from "./display";
import {
  type RGB,
  type Lander,
  type MapLine,
  MAP_WIDTH,
  S,
  generateTerrain,
  createDefaultLander,
  getTerrainHeightAt,
} from "./simulation";
import {
  MSG_WORLD,
  MSG_CRASH,
  decodeWorldUpdate,
  decodeCrash,
  unpackThrust,
  unpackState,
} from "./protocol";

// ─── Constants ────────────────────────────────────────────────

const MAX_ZOOM = 4;
const MAX_DT = 0.1; // cap delta-time to prevent physics explosions

// ─── Types ────────────────────────────────────────────────────

type CrashEffect = Grave & { time: number };

interface Grave {
  x: number;
  y: number;
  color: RGB;
}

type Pilot = { slot: number; name?: string; pilotId: string };

// Network message types (JSON only — world/crash are binary)
type ServerMessage =
  | {
      type: "init";
      camera: CameraState;
      self: { lander: Lander; score: number; elapsedMs: number } | null;
      roundId: number;
      epoch: number;
      authority: string | null;
      endgameMs: number;
      stats: SessionStats | null;
      playSchedule: PlaySchedule | null;
      id: string;
      name?: string;
      color: RGB;
      slot: number;
      seed: number;
      stage: number;
      revealMs: number;
      players: Record<string, Pilot & Lander>;
    }
  | { type: "superseded" }
  | { type: "stats"; stats: SessionStats | null }
  | { type: "play_schedule"; schedule: PlaySchedule | null; epoch: number }
  | { type: "camera"; camera: CameraState }
  | (Pilot & { type: "player_join"; id: string; lander: Lander })
  | { type: "player_leave"; id: string }
  | { type: "new_round"; roundId: number; seed: number; revealMs: number }
  | { type: "stage"; roundId: number; stage: number }
  | { type: "endgame_start"; roundId: number }
  | { type: "endgame_cancel"; roundId: number }
  | { type: "result_ack"; roundId: number; authority: string; score: number };

// ─── Ship Rendering ──────────────────────────────────────────

function drawShip(
  ctx: CanvasRenderingContext2D,
  l: Lander,
  scale: number,
  frameCount: number,
): void {
  ctx.save();
  const [r, g, b] = l.color;
  ctx.strokeStyle = `rgb(${r},${g},${b})`;
  ctx.lineWidth = 3 / scale;
  ctx.translate(l.x, -l.y);
  ctx.rotate(l.r);

  // Ship body — batched into a single path
  ctx.beginPath();

  // Wings
  ctx.moveTo(-8 * S, 0);
  ctx.lineTo(-5 * S, 0);
  ctx.moveTo(5 * S, 0);
  ctx.lineTo(8 * S, 0);

  // Landing legs
  ctx.moveTo(-6.5 * S, 0);
  ctx.lineTo(-3.5 * S, -4 * S);
  ctx.moveTo(6.5 * S, 0);
  ctx.lineTo(3.5 * S, -4 * S);

  // Undercarriage
  ctx.moveTo(2 * S, -4 * S);
  ctx.lineTo(3 * S, -1.5 * S);
  ctx.lineTo(-3 * S, -1.5 * S);
  ctx.lineTo(-2 * S, -4 * S);

  // Cabin
  ctx.moveTo(-4.5 * S, -4 * S);
  ctx.lineTo(-4.5 * S, -5.5 * S);
  ctx.lineTo(4.5 * S, -5.5 * S);
  ctx.lineTo(4.5 * S, -4 * S);
  ctx.lineTo(-4.5 * S, -4 * S);

  // Cockpit
  ctx.moveTo(-2 * S, -5.5 * S);
  ctx.lineTo(-4 * S, -7.5 * S);
  ctx.lineTo(-4 * S, -11.5 * S);
  ctx.lineTo(-2 * S, -13.5 * S);
  ctx.lineTo(2 * S, -13.5 * S);
  ctx.lineTo(4 * S, -11.5 * S);
  ctx.lineTo(4 * S, -7.5 * S);
  ctx.lineTo(2 * S, -5.5 * S);

  ctx.stroke();

  // Engine flame (separate — animated)
  if (l.a === 0 && l.t > 0) {
    const flicker = Math.sin(frameCount * 0.5) * 3 * S * l.t;
    const flameLen = -1.5 * S + flicker + 10 * S * l.t;
    ctx.beginPath();
    ctx.moveTo(-2 * S, -1.5 * S);
    ctx.lineTo(0, flameLen);
    ctx.moveTo(2 * S, -1.5 * S);
    ctx.lineTo(0, flameLen);
    ctx.stroke();
  }

  ctx.restore();
}

// ─── Terrain Rendering ───────────────────────────────────────

function drawTerrain(
  ctx: CanvasRenderingContext2D,
  mapLines: MapLine[],
  scale: number,
  offset: number,
  progress = 1,
): void {
  const ox = offset * MAP_WIDTH;

  const totalLength = mapLines.reduce(
    (sum, line) => sum + Math.hypot(line[2] - line[0], line[3] - line[1]), 0,
  );
  let remaining = totalLength * progress;
  ctx.save();
  ctx.strokeStyle = "#ffffff";
  for (const line of mapLines) {
    if (remaining <= 0) break;
    const length = Math.hypot(line[2] - line[0], line[3] - line[1]);
    const fraction = length === 0 ? 1 : Math.min(1, remaining / length);
    const x = line[0] + (line[2] - line[0]) * fraction + ox;
    const y = line[1] + (line[3] - line[1]) * fraction;
    ctx.lineWidth = (line[1] === line[3] ? 6 : 3) / scale;
    ctx.beginPath();
    ctx.moveTo(line[0] + ox, line[1]);
    ctx.lineTo(x, y);
    ctx.stroke();
    if (progress < 1 && remaining <= length) {
      ctx.shadowColor = "#ffffff";
      ctx.shadowBlur = 14;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(x, y, 5 / scale, 0, Math.PI * 2);
      ctx.fill();
    }
    remaining -= length;
  }
  ctx.restore();
}

// ─── Crash Effect ─────────────────────────────────────────────

function drawCrashEffect(ctx: CanvasRenderingContext2D, crash: CrashEffect, scale: number): void {
  ctx.save();
  const [r, g, b] = crash.color;
  ctx.strokeStyle = `rgb(${r},${g},${b})`;
  ctx.lineWidth = 5 / scale;
  ctx.translate(crash.x, -crash.y);

  const innerR = 0.008 * crash.time;
  const outerR = 0.02 * crash.time;

  ctx.beginPath();
  for (let i = 0; i < Math.PI * 2; i += Math.PI / 4) {
    const sinI = Math.sin(i);
    const cosI = Math.cos(i);
    const sinPlus = Math.sin(i + Math.PI / 8);
    const cosPlus = Math.cos(i + Math.PI / 8);
    const sinMinus = Math.sin(i - Math.PI / 8);
    const cosMinus = Math.cos(i - Math.PI / 8);

    ctx.moveTo(sinPlus * innerR, cosPlus * innerR);
    ctx.lineTo(sinI * outerR, cosI * outerR);
    ctx.moveTo(sinMinus * innerR, cosMinus * innerR);
    ctx.lineTo(sinI * outerR, cosI * outerR);
  }
  ctx.stroke();

  ctx.restore();
}

// ─── Grave Rendering ──────────────────────────────────────────

function drawGrave(ctx: CanvasRenderingContext2D, grave: Grave, scale: number): void {
  ctx.save();
  const [r, g, b] = grave.color;
  ctx.strokeStyle = `rgb(${r},${g},${b})`;
  ctx.lineWidth = 3 / scale;
  ctx.translate(grave.x, -grave.y);

  const s = 6;
  ctx.beginPath();
  ctx.moveTo(-s, -s * 2);
  ctx.lineTo(s, 0);
  ctx.moveTo(s, -s * 2);
  ctx.lineTo(-s, 0);
  ctx.stroke();

  ctx.restore();
}

// ─── Arcade Button Rendering ─────────────────────────────────

function drawArcadeBtn(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  label: string,
  active: boolean,
): void {
  ctx.save();

  // Outer glow when active
  if (active) {
    ctx.shadowColor = "rgba(255, 255, 255, 0.5)";
    ctx.shadowBlur = 18;
  }

  // Button housing (outer ring)
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = active ? "rgba(255, 255, 255, 0.1)" : "rgba(255, 255, 255, 0.03)";
  ctx.fill();
  ctx.strokeStyle = active ? "rgba(255, 255, 255, 0.8)" : "rgba(255, 255, 255, 0.2)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.shadowBlur = 0;

  // Inner raised surface
  ctx.beginPath();
  ctx.arc(x, y, r * 0.65, 0, Math.PI * 2);
  ctx.fillStyle = active ? "rgba(255, 255, 255, 0.07)" : "rgba(255, 255, 255, 0.015)";
  ctx.fill();
  ctx.strokeStyle = active ? "rgba(255, 255, 255, 0.5)" : "rgba(255, 255, 255, 0.1)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Label
  ctx.fillStyle = active ? "rgba(255, 255, 255, 0.9)" : "rgba(255, 255, 255, 0.3)";
  ctx.font = `${r * 0.55}px 'PixelHackers', monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x, y);

  ctx.restore();
}

// ─── Main Game ────────────────────────────────────────────────

export function startGame(
  canvas: HTMLCanvasElement,
  socketUrl: string,
  options: { display?: boolean; name?: string } = {},
): () => void {
  const display = options.display === true;
  const statsScreen = display ? createStatsScreen(name => socket.send(JSON.stringify({ type: "start_session", name }))) : null;
  const scheduleScreen = createPlayScheduleScreen(display);
  const displaySettings = display ? createDisplaySettings(
    (sessionId, patch) => socket.send(JSON.stringify({ type: "options", sessionId, ...patch })),
    sessionId => socket.send(JSON.stringify({ type: "quit_session", sessionId })),
    () => statsScreen?.hide(),
  ) : null;
  const _ctx = canvas.getContext("2d");
  if (!_ctx) throw new Error("Canvas 2D context not supported");
  const ctx = _ctx;

  // ── State ──
  let myColor: RGB = [255, 255, 255];
  let localFlight = new LocalFlight(createDefaultLander(myColor));
  let myLander = localFlight.render();
  let roundId = 0;
  let epoch = 0;
  let authority: string | null = null;
  let resultPending = false;
  // Binary updates address ships by slot. Only remote ships belong here.
  const fleet = new Map<number, {
    id: string; name: string; pilotId: string; view: RemoteLander;
    approaching: boolean; holdUntil: number;
  }>();
  function join(id: string, pilot: Pilot, lander: Lander) {
    fleet.set(pilot.slot, {
      id, name: pilot.name ?? "Pilot", pilotId: pilot.pilotId,
      view: new RemoteLander(lander, performance.now()), approaching: false, holdUntil: 0,
    });
  }

  let crashes: CrashEffect[] = [];
  let graves: Grave[] = [];
  let mapLines: MapLine[] = [];
  let gameStage = 1;
  let activeSessionId: string | null = null;
  let myName = "Pilot";
  let mySlot = -1;
  let displayCamera: CameraState = { custom: null, followPilotId: null };
  let frameCount = 0;
  let lastTime = 0;
  let lastStateTime = 0;
  let stateSeq = 0;
  let endgameStartTime = 0;
  let endgameActive = false;
  let connected = false;
  let superseded = false;
  let animationId = 0;
  let myScore = 0;
  let roundStartTime = 0;
  let revealStartTime = 0;
  let revealDuration = 0;
  let pausedAt: number | null = null;
  const isMobile = window.matchMedia("(pointer: coarse)").matches;

  // Smooth camera zoom
  let smoothCamS = 0;
  let displayCameras = new Map<string, { x: number; y: number; scale: number }>();
  let landings: { name: string; color: RGB; expires: number }[] = [];
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");


  // ── Input ──
  const keysDown = new Set<string>();

  function onKeyDown(e: KeyboardEvent): void {
    if (display) {
      if (e.target instanceof Element && e.target.closest("input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
      if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "q" && activeSessionId) {
        e.preventDefault();
        socket.send(JSON.stringify({ type: "quit_session", sessionId: activeSessionId }));
      }
      if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        displaySettings?.hide();
        statsScreen?.toggle();
      }
      if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        displaySettings?.toggle();
      }
      if (e.key === "Escape") { statsScreen?.hide(); displaySettings?.hide(); }
      return;
    }
    if (pausedAt !== null || !connected || superseded) return;
    keysDown.add(e.key);
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(e.key)) {
      e.preventDefault();
    }
  }
  function onKeyUp(e: KeyboardEvent): void {
    keysDown.delete(e.key);
  }

  window.addEventListener("keydown", onKeyDown);
  if (!display) window.addEventListener("keyup", onKeyUp);

  // Touch input
  let activeTouches: { x: number; y: number }[] = [];
  function handleTouch(e: TouchEvent): void {
    e.preventDefault();
    activeTouches = pausedAt !== null ? [] : Array.from(e.touches).map((t) => ({ x: t.clientX, y: t.clientY }));
  }
  if (!display) {
    canvas.addEventListener("touchstart", handleTouch);
    canvas.addEventListener("touchmove", handleTouch);
    canvas.addEventListener("touchend", handleTouch);
    canvas.addEventListener("touchcancel", handleTouch);
  }

  // ── Resize (with HiDPI support) ──
  const baseDpr = window.devicePixelRatio || 1;
  let dpr = baseDpr;

  function resize(): void {
    dpr = window.devicePixelRatio || 1;
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    canvas.style.width = `${window.innerWidth}px`;
    canvas.style.height = `${window.innerHeight}px`;
  }
  resize();
  window.addEventListener("resize", resize);

  // ── Load font ──
  const pixelFont = new FontFace("PixelHackers", "url(/PixelHackers.woff2)");
  pixelFont
    .load()
    .then((f) => document.fonts.add(f))
    .catch(() => {});

  // ── Network ──
  let pilotId: string = crypto.randomUUID();
  if (!display) {
    try {
      const savedId = localStorage.getItem("lunar-pilot-id");
      if (savedId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(savedId)) pilotId = savedId;
      localStorage.setItem("lunar-pilot-id", pilotId);
    } catch { /* Browser storage is optional. */ }
  }
  const query = new URLSearchParams(display ? { mode: "display" } : { name: normalizeName(options.name) || "Pilot", pilotId });
  const socket = new ReconnectingWebSocket(socketUrl + "?" + query, [], {maxEnqueuedMessages: 0});

  socket.binaryType = "arraybuffer";

  socket.addEventListener("open", () => {
    // Wait for init before sending any state on a new transport.
    connected = false;
  });
  socket.addEventListener("close", (event) => {
    connected = false;
    clearControls();
    localFlight.freeze();
    if ((event as CloseEvent).code === 4001) {
      superseded = true;
      socket.close();
    }
  });

  function updatePlaySchedule(schedule: PlaySchedule | null): void {
    const now = performance.now();
    if (schedule?.phase === "paused" && pausedAt === null) {
      pausedAt = now;
      clearControls();
      localFlight.freeze();
    } else if (schedule?.phase !== "paused" && pausedAt !== null) {
      const duration = now - pausedAt;
      roundStartTime += duration;
      revealStartTime += duration;
      endgameStartTime += duration;
      pausedAt = null;
      for (const { view } of fleet.values()) view.receivedAt = now;
    }
    lastTime = 0;
    scheduleScreen.update(schedule);
  }

  function resetRound(data: Extract<ServerMessage, { type: "init" | "new_round" }>) {
    const now = performance.now();
    const self = data.type === "init" ? data.self : null;
    roundId = data.roundId;
    gameStage = data.type === "init" ? data.stage : 2;
    mapLines = generateTerrain(data.seed);
    roundStartTime = revealStartTime = now;
    revealDuration = data.revealMs;
    stateSeq = lastTime = lastStateTime = smoothCamS = 0;
    endgameActive = resultPending = false;
    clearControls();
    landings = [];
    crashes = [];
    graves = [];
    displayCameras.clear();
    localFlight = new LocalFlight(self?.lander ?? createDefaultLander(myColor), self?.elapsedMs ?? 0);
    myLander = localFlight.render();
    if (data.type === "init") {
      fleet.clear();
      for (const [id, player] of Object.entries(data.players)) join(id, player, player);
    } else {
      for (const [slot, ship] of fleet) {
        join(ship.id, { ...ship, slot }, createDefaultLander(ship.view.snapshot.color));
      }
    }
  }

  socket.addEventListener("message", (e) => {
    // Binary messages: world updates and crash events
    if (e.data instanceof ArrayBuffer) {
      const msgType = new Uint8Array(e.data)[0];
      if (msgType === MSG_WORLD) {
        const world = decodeWorldUpdate(e.data);
        if (!connected || !world || world.roundId !== roundId) return;
        for (const p of world.players) {
          const ship = fleet.get(p.slot);
          if (!ship || p.slot === mySlot) continue;
          const { view, name } = ship;
          const color = view.snapshot.color;
          const now = performance.now();
          const a = unpackState(p.flags);
          if (a === 1 && view.snapshot.a === 0) {
            landings.push({ name, color, expires: now + 5000 });
            landings = landings.slice(-3);
            if (ship.approaching) ship.holdUntil = now + 3000;
          }
          view.receive({ ...p, color, a, t: unpackThrust(p.flags) }, now);
        }
      } else if (msgType === MSG_CRASH) {
        const c = decodeCrash(e.data);
        if (connected && c && c.roundId === roundId && c.slot !== mySlot) {
          crashes.push({ x: c.x, y: c.y, time: 0, color: c.color });
          graves.push({ x: c.x, y: c.y, color: c.color });
        }
      }
      return;
    }

    // JSON messages
    let data: ServerMessage;
    try {
      data = JSON.parse(e.data);
    } catch {
      return;
    }

    if (!data || typeof data !== "object") return;
    if (data.type !== "init" && !connected) return;
    switch (data.type) {
      case "result_ack":
        if (data.roundId === roundId && data.authority === authority) {
          myScore = data.score;
          resultPending = false;
        }
        break;
      case "play_schedule":
        epoch = data.epoch;
        updatePlaySchedule(data.schedule);
        break;
      case "camera":
        displayCamera = data.camera;
        break;
      case "superseded":
        superseded = true;
        connected = false;
        clearControls();
        localFlight.freeze();
        socket.close();
        break;
      case "stats":
      case "init":
        if (data.type === "init") {
          if (superseded) return;
          connected = true;
          epoch = data.epoch;
          authority = data.authority;
          displayCamera = data.camera;
          myName = data.name ?? (normalizeName(options.name) || "Pilot");
          myColor = data.color;
          mySlot = data.slot;
          myScore = data.self?.score ?? 0;
          resetRound(data);
          endgameActive = data.endgameMs > 0;
          endgameStartTime = performance.now() - (6000 - data.endgameMs);
          pausedAt = null;
          updatePlaySchedule(data.playSchedule ?? null);
          if (document.hidden && !display) suspendFlight();
        }
        activeSessionId = data.stats?.id ?? null;
        statsScreen?.update(data.stats);
        displaySettings?.update(data.stats);
        break;
      case "player_join":
        join(data.id, data, data.lander);
        break;
      case "player_leave":
        for (const [slot, ship] of fleet) if (ship.id === data.id) fleet.delete(slot);
        break;
      case "new_round":
        resetRound(data);
        break;

      case "stage":
        if (data.roundId !== roundId) break;
        lastTime = 0;
        localFlight.freeze();
        if (data.stage === 0) {
          roundStartTime = performance.now();
          for (const { view } of fleet.values()) view.receivedAt = performance.now();
        }
        gameStage = data.stage;
        break;

      case "endgame_start":
        if (data.roundId !== roundId) break;
        endgameActive = true;
        endgameStartTime = performance.now();
        break;

      case "endgame_cancel":
        if (data.roundId !== roundId) break;
        endgameActive = false;
        break;
    }
  });

  function clearControls(): void {
    keysDown.clear();
    activeTouches = [];
  }

  function suspendFlight(): void {
    if (display || superseded) return;
    sendState();
    if (connected && socket.readyState === 1) socket.send(JSON.stringify({ type: "suspend", authority }));
    connected = false;
    clearControls();
    localFlight.freeze();
    socket.close(); // Stop auto-retries until the browser is visible again.
  }

  function onVisibilityChange(): void {
    lastTime = 0;
    if (display || superseded) return;
    if (document.hidden) suspendFlight();
    else socket.reconnect(); // Fresh init transfers only the server's accepted flight.
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("blur", clearControls);

  function sendState(): void {
    if (display || superseded || !connected || !authority || socket.readyState !== 1 ||
      pausedAt !== null || gameStage !== 0 || (localFlight.lander.a !== 0 && !resultPending)) return;
    socket.send(JSON.stringify({
      type: "state", roundId, epoch, authority, seq: ++stateSeq,
      lander: reportedLander(localFlight.lander), elapsedMs: localFlight.elapsedMs,
      result: localFlight.result,
    }));
  }

  // ── Game Loop ──
  function loop(time: number): void {
    animationId = requestAnimationFrame(loop);

    const frameMs = lastTime === 0 ? 0 : time - lastTime;
    const rawDt = Math.min(frameMs / 1000, MAX_DT);
    lastTime = time;
    frameCount++;

    // Logical canvas dimensions (CSS pixels)
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;

    // The pause screen covers the game. Freeze rendering and controls as well as physics.
    if (pausedAt !== null) return;

    // ── Mobile button positions ──
    const btnR = Math.max(Math.min(w, h) * 0.09, 32);
    const btnBaseY = h - btnR * 2.8;
    const btnGap = btnR * 2.5;
    const leftBtn = { x: w / 2 - btnGap, y: btnBaseY };
    const rightBtn = { x: w / 2 + btnGap, y: btnBaseY };
    const thrustBtn = { x: w / 2, y: btnBaseY - btnR * 1.8 };
    const hitR2 = btnR * 1.4 * (btnR * 1.4);

    // ── Handle Input ──
    let rotation: -1 | 0 | 1 = 0;
    let foundLT = false;
    let foundRT = false;
    let foundCT = false;

    if (isMobile) {
      for (const touch of activeTouches) {
        const dxL = touch.x - leftBtn.x,
          dyL = touch.y - leftBtn.y;
        const dxR = touch.x - rightBtn.x,
          dyR = touch.y - rightBtn.y;
        const dxT = touch.x - thrustBtn.x,
          dyT = touch.y - thrustBtn.y;
        if (dxL * dxL + dyL * dyL <= hitR2) foundLT = true;
        if (dxR * dxR + dyR * dyR <= hitR2) foundRT = true;
        if (dxT * dxT + dyT * dyT <= hitR2) foundCT = true;
      }
    }

    if (keysDown.has("ArrowLeft") || keysDown.has("a") || keysDown.has("A") || foundLT)
      rotation = -1;
    if (keysDown.has("ArrowRight") || keysDown.has("d") || keysDown.has("D") || foundRT)
      rotation = rotation === -1 ? 0 : 1;
    const thrust: 0 | 1 =
      keysDown.has("ArrowUp") || keysDown.has("w") || keysDown.has("W") || foundCT ? 1 : 0;

    // Local simulation is independent of the arrival rate of server messages.
    if (!display && connected && !superseded && !document.hidden && gameStage === 0) {
      if (frameMs > MAX_FRAME_GAP_MS) {
        // Browser/OS suspension without visibilitychange: reacquire ownership,
        // never fast-forward a long backlog or upload an obsolete round.
        suspendFlight();
        socket.reconnect();
      } else {
        const result = localFlight.advance(frameMs, { thrust, rotation, seq: 0 }, mapLines);
        myLander = localFlight.render();
        if (result) {
          resultPending = true;
          myScore += result.points;
          if (myLander.a === 1) {
            landings.push({ name: myName, color: myColor, expires: time + 5000 });
            landings = landings.slice(-3);
          } else {
            crashes.push({ x: myLander.x, y: myLander.y, time: 0, color: myColor });
            graves.push({ x: myLander.x, y: myLander.y, color: myColor });
          }
        }
        if (result || time - lastStateTime >= FLIGHT_TICK_MS) {
          lastStateTime = time;
          sendState();
        }
      }
    }
    if (gameStage === 0 && connected) {
      for (const { view } of fleet.values()) view.sample(time, rawDt * 1000);
    }

    // ── Render ──
    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, w, h);

    // Age effects once per frame, regardless of the number of split-screen panels.
    crashes = crashes.filter((crash) => {
      crash.time += rawDt * 1000;
      return crash.time < 1000;
    });

    function drawName(lander: Lander, name: string, camS: number): void {
      // Counter-scale the label so it remains upright and readable at every zoom level.
      ctx.save();
      ctx.translate(lander.x, -lander.y);
      ctx.scale(1 / camS, 1 / camS);
      ctx.font = `${isMobile ? 12 : 16}px 'PixelHackers', monospace`;
      ctx.textAlign = "center";
      const width = ctx.measureText(name).width;
      ctx.fillStyle = "rgba(0, 0, 0, 0.8)";
      ctx.fillRect(-width / 2 - 4, -camS * 24 - 36, width + 8, 24);
      ctx.fillStyle = `rgb(${lander.color.join(",")})`;
      ctx.fillText(name, 0, -camS * 24 - 18);
      ctx.restore();
    }

    function drawWorld(camS: number): void {
      const drawScale = (camS * dpr) / baseDpr;
      const progress = gameStage === 2 && !reducedMotion.matches
        ? Math.min(1, (time - revealStartTime) / Math.max(1, revealDuration))
        : 1;
      drawTerrain(ctx, mapLines, drawScale, -1, progress);
      drawTerrain(ctx, mapLines, drawScale, 0, progress);
      drawTerrain(ctx, mapLines, drawScale, 1, progress);
      if (gameStage === 2) return;
      const offsets = display ? [-MAP_WIDTH, 0, MAP_WIDTH] : [0];
      for (const offset of offsets) {
        ctx.save();
        ctx.translate(offset, 0);
        for (const grave of graves) drawGrave(ctx, grave, drawScale);
        for (const { view, name } of fleet.values()) {
          const lander = view.rendered;
          if (lander.a === 2) continue;
          drawShip(ctx, lander, drawScale, frameCount);
          drawName(lander, name, camS);
        }
        for (const crash of crashes) drawCrashEffect(ctx, crash, drawScale);
        ctx.restore();
      }
      if (!display && myLander.a !== 2) {
        drawShip(ctx, myLander, drawScale, frameCount);
        drawName(myLander, myName, camS);
      }
    }

    if (display) {
      // Fit the entire terrain and every ship, including ships above the starting altitude.
      const terrainTop = Math.max(1200, ...mapLines.map((line) => Math.max(line[1], line[3])));
      let worldTop = terrainTop;
      let worldBottom = 0;
      const ships = [];
      let followed;
      for (const [slot, ship] of fleet) {
        const lander = ship.view.rendered;
        worldTop = Math.max(worldTop, lander.y + 60);
        worldBottom = Math.min(worldBottom, lander.y - 60);
        const altitude = lander.y - getTerrainHeightAt(lander.x, mapLines);
        ship.approaching = gameStage === 0 && lander.a === 0 && lander.vy <= 0 &&
          altitude >= 0 && altitude < (ship.approaching ? 320 : 250);
        const holding = gameStage === 0 && lander.a === 1 && time < ship.holdUntil;
        const target = { id: ship.id, name: ship.name, slot, lander };
        if (ship.approaching || holding) ships.push(target);
        if (ship.pilotId === displayCamera.followPilotId) followed = target;
      }
      const padding = 40;
      const fleetScale = Math.max(
        0.01,
        Math.min((w - padding * 2) / MAP_WIDTH, (h - padding * 2) / (worldTop - worldBottom)),
      );
      ships.sort((a, b) => a.slot - b.slot);
      const groups = cameraGroups(ships, followed, mapLines, w, h);
      const viewports = displayViewports(Math.max(1, groups.length), w, h);
      const nextCameras = new Map<string, { x: number; y: number; scale: number }>();
      for (let i = 0; i < viewports.length; i++) {
        const viewport = viewports[i];
        const group = groups[i];
        const highFollow = followed && followed.lander.y - getTerrainHeightAt(followed.lander.x, mapLines) > 250 ? followed.lander : null;
        const bounds = group
          ? highFollow ? { x: highFollow.x, y: highFollow.y, width: 400, height: 300 } : approachBounds(group, mapLines)
          : {
              x: displayCamera.custom?.x ?? MAP_WIDTH / 2,
              y: displayCamera.custom?.y ?? (worldTop + worldBottom) / 2,
              width: MAP_WIDTH,
              height: worldTop - worldBottom,
            };
        const key = group ? group.map((ship) => ship.id).join(",") : "fleet";
        const targetScale = group
          ? Math.max(
              0.01,
              Math.min(
                isMobile ? 2 : MAX_ZOOM,
                (viewport.width - 40) / bounds.width,
                (viewport.height - 100) / bounds.height,
              ),
            )
          : fleetScale * (displayCamera.custom?.zoom ?? 1);
        // New panels begin centered on their ships; existing panels track smoothly.
        const previous =
          displayCameras.get(key) ??
          (viewports.length === 1 && displayCameras.size === 1
            ? displayCameras.values().next().value
            : undefined);
        const camera = previous
          ? { ...previous }
          : { x: bounds.x, y: bounds.y, scale: targetScale };
        const blend = reducedMotion.matches ? 1 : 1 - Math.exp(-rawDt / 0.24);
        camera.x =
          (camera.x + wrappedDistance(bounds.x - camera.x) * blend + MAP_WIDTH) % MAP_WIDTH;
        camera.y += (bounds.y - camera.y) * blend;
        camera.scale += (targetScale - camera.scale) * blend;
        nextCameras.set(key, camera);
        ctx.save();
        ctx.beginPath();
        ctx.rect(viewport.x, viewport.y, viewport.width, viewport.height);
        ctx.clip();
        ctx.save();
        ctx.translate(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2 + 20);
        ctx.scale(camera.scale, camera.scale);
        ctx.translate(-camera.x, camera.y);
        drawWorld(camera.scale);
        ctx.restore();
        if (group) {
          ctx.textAlign = "center";
          ctx.font = `${isMobile ? 14 : 20}px 'PixelHackers', monospace`;
          for (let j = 0; j < group.length; j++) {
            const { name, lander } = group[j];
            const label = `${name} ${followed ? "FOLLOWING" : lander.a === 1 ? "LANDED" : "APPROACHING"}`;
            const labelY = viewport.y + 28 + j * 26;
            ctx.fillStyle = "rgba(0, 0, 0, 0.85)";
            ctx.fillRect(viewport.x, labelY - 24, viewport.width, 26);
            ctx.fillStyle = `rgb(${lander.color.join(",")})`;
            ctx.fillText(label, viewport.x + viewport.width / 2, labelY, viewport.width - 24);
          }
        }
        if (viewports.length > 1) {
          ctx.strokeStyle = "rgba(255, 255, 255, 0.3)";
          ctx.lineWidth = 2;
          ctx.strokeRect(viewport.x, viewport.y, viewport.width, viewport.height);
        }
        ctx.restore();
      }
      displayCameras = nextCameras;
    } else {
      ctx.save();
      let camS: number;
      if (gameStage === 0) {
        const camX = -myLander.x;
        const camY = myLander.y;
        const maxZoom = isMobile ? 2 : MAX_ZOOM;
        const minZoom = isMobile ? 0.25 : 0.4;
        const zoomThreshold = 250; // altitude above terrain where zoom kicks in

        const terrainH = getTerrainHeightAt(myLander.x, mapLines);
        const altAboveTerrain = Math.max(myLander.y - terrainH, 20);

        let targetCamS: number;
        if (altAboveTerrain > zoomThreshold) {
          // Far from terrain — fixed wide zoom
          targetCamS = minZoom;
        } else {
          // Close to terrain — zoom in proportionally
          targetCamS = Math.min(h / 2 / altAboveTerrain, maxZoom);
        }

        // Smooth the camera zoom (frame-rate independent)
        if (smoothCamS === 0) smoothCamS = targetCamS;
        const smoothFactor = 1 - Math.pow(0.98, rawDt * 60);
        smoothCamS += (targetCamS - smoothCamS) * smoothFactor;
        camS = smoothCamS;

        ctx.translate(w / 2, h / 2);
        ctx.scale(camS, camS);
        ctx.translate(camX, camY);
      } else {
        const dim = Math.min(w, h);
        camS = Math.min((w - 32) / MAP_WIDTH, (h - 160) / 1400);

        ctx.translate(w / 2, h / 2);
        ctx.scale(camS, camS);
        ctx.translate(-MAP_WIDTH / 2, dim / 2);
      }

      drawWorld(camS);
      ctx.restore(); // camera
    }

    // ── Mobile controls (arcade buttons, drawn under HUD text) ──
    if (!display && isMobile) {
      drawArcadeBtn(ctx, leftBtn.x, leftBtn.y, btnR, "\u25C0", foundLT);
      drawArcadeBtn(ctx, rightBtn.x, rightBtn.y, btnR, "\u25B6", foundRT);
      drawArcadeBtn(ctx, thrustBtn.x, thrustBtn.y, btnR, "\u25B2", foundCT);
    }

    // ── HUD (drawn in screen space, on top of everything) ──
    const hudSize = isMobile ? 14 : 22;
    const hudLine = isMobile ? 22 : 32;
    const hudPad = 12;

    if (!display && gameStage === 0) {
      ctx.font = `${hudSize}px 'PixelHackers', monospace`;
      ctx.fillStyle = "#ffffff";

      // ── Left column (top-left) ──
      ctx.textAlign = "left";
      const scoreStr = String(myScore).padStart(4, "0");
      const elapsed = (performance.now() - roundStartTime) / 1000;
      const mins = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const secs = String(Math.floor(elapsed % 60)).padStart(2, "0");
      const fuelStr = String(Math.floor(myLander.fuel));

      ctx.fillText(`SCORE    ${scoreStr}`, hudPad, hudLine);
      ctx.fillText(`TIME     ${mins} ${secs}`, hudPad, hudLine * 2);
      ctx.fillText(`FUEL     ${fuelStr}`, hudPad, hudLine * 3);

      // ── Right column (top-right) ──
      ctx.textAlign = "right";
      const alt = Math.floor(myLander.y);
      const absVx = Math.floor(Math.abs(myLander.vx));
      const absVy = Math.floor(Math.abs(myLander.vy));
      const hArrow = myLander.vx >= 0 ? "\u2192" : "\u2190";
      const vArrow = myLander.vy >= 0 ? "\u2191" : "\u2193";

      ctx.fillText(`ALTITUDE  ${alt}`, w - hudPad, hudLine);
      ctx.fillText(`HORIZONTAL SPEED  ${absVx} ${hArrow}`, w - hudPad, hudLine * 2);
      ctx.fillText(`VERTICAL SPEED  ${absVy} ${vArrow}`, w - hudPad, hudLine * 3);
    }

    landings = landings.filter((landing) => landing.expires > time);
    ctx.textAlign = "center";
    ctx.font = `${isMobile ? 18 : 28}px 'PixelHackers', monospace`;
    for (let i = 0; i < landings.length; i++) {
      const landing = landings[i];
      const message = `${landing.name} LANDED!`;
      const y = (display ? h - 32 : h * 0.7) - (landings.length - 1 - i) * 40;
      const width = Math.min(ctx.measureText(message).width, Math.max(1, w - 32));
      ctx.fillStyle = "rgba(0, 0, 0, 0.85)";
      ctx.fillRect(w / 2 - width / 2 - 16, y - 30, width + 32, 40);
      ctx.fillStyle = `rgb(${landing.color.join(",")})`;
      ctx.fillText(message, w / 2, y, width);
    }

    // Win/crash overlay
    ctx.textAlign = "center";
    ctx.font = `${isMobile ? 32 : 48}px 'PixelHackers', monospace`;
    if (!display && myLander.a === 1) {
      ctx.fillStyle = "#00ff64";
      ctx.fillText("LANDED", w / 2, h / 3);
    } else if (!display && myLander.a === 2) {
      ctx.fillStyle = "#ff5050";
      ctx.fillText("CRASHED", w / 2, h / 3);
    }

    // Endgame countdown (centered below win/crash overlay to avoid HUD overlap)
    if (endgameActive && gameStage === 0) {
      const elapsedEnd = (performance.now() - endgameStartTime) / 1000;
      const remaining = Math.max(0, 6 - elapsedEnd);
      ctx.textAlign = "center";
      ctx.font = `${hudSize}px 'PixelHackers', monospace`;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(`NEW ROUND: ${remaining.toFixed(1)}`, w / 2, h / 3 + (isMobile ? 48 : 64));
    }

    if (gameStage === 2) {
      ctx.textAlign = "center";
      ctx.font = `${isMobile ? 16 : 24}px 'PixelHackers', monospace`;
      ctx.fillStyle = "#ffffff";
      ctx.fillText("MAPPING LANDING ZONE", w / 2, hudLine);
    }

    if (gameStage === 1) {
      ctx.textAlign = "center";
      ctx.font = `${isMobile ? 24 : 36}px 'PixelHackers', monospace`;
      ctx.fillStyle = "#ffffff";
      ctx.fillText("WAITING FOR NEXT ROUND", w / 2, h / 2);
    }

    // Connection indicator
    if (!connected) {
      ctx.textAlign = "center";
      ctx.font = `${isMobile ? 16 : 24}px 'PixelHackers', monospace`;
      ctx.fillStyle = "#ff5050";
      ctx.fillText(superseded ? "SHIP ACTIVE IN ANOTHER TAB" : "CONNECTING...", w / 2, h - (isMobile ? 16 : 32));
    }

    ctx.restore(); // dpr scale
  }

  animationId = requestAnimationFrame(loop);

  // ── Cleanup ──
  return () => {
    scheduleScreen.destroy();
    displaySettings?.destroy();
    statsScreen?.destroy();
    cancelAnimationFrame(animationId);
    socket.close();
    window.removeEventListener("resize", resize);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("blur", clearControls);
    canvas.removeEventListener("touchstart", handleTouch);
    canvas.removeEventListener("touchmove", handleTouch);
    canvas.removeEventListener("touchend", handleTouch);
    canvas.removeEventListener("touchcancel", handleTouch);
  };
}
