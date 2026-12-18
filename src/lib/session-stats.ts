import { defaultDisplayOptions, type DisplayOptions } from "./display-options.js";
export interface PilotStats {
  id: string;
  name: string;
  landed: number;
  crashed: number;
  streak: number;
  bestStreak: number;
  fastestMs: number | null;
  playedMs: number;
  activeSince: number;
  connections: number;
}
export const SESSION_DURATION_MS = 12 * 60 * 60 * 1000;

export interface SessionStats {
  options: DisplayOptions;
  id: string;
  name: string;
  expiresAt: number;
  startedAt: number;
  updatedAt: number;
  joined: number;
  landed: number;
  crashed: number;
  pilots: PilotStats[];
}
export function createSession(id: string, name: string, now = Date.now()) {
  return restoreSession({
    options: defaultDisplayOptions(),
    id,
    name,
    expiresAt: now + SESSION_DURATION_MS,
    startedAt: now,
    updatedAt: now,
    joined: 0,
    landed: 0,
    crashed: 0,
    pilots: [],
  });
}
export function restoreSession(state: SessionStats) {
  state.options ??= defaultDisplayOptions();
  // Active connections cannot survive a server restart.
  for (const pilot of state.pilots) {
    if (pilot.connections) pilot.playedMs += Math.max(0, state.updatedAt - pilot.activeSince);
    pilot.connections = 0;
    pilot.activeSince = 0;
  }
  function join(id: string, name: string, now = Date.now()): void {
    let pilot = state.pilots.find((p) => p.id === id);
    if (!pilot) {
      pilot = {
        id,
        name,
        landed: 0,
        crashed: 0,
        streak: 0,
        bestStreak: 0,
        fastestMs: null,
        playedMs: 0,
        activeSince: 0,
        connections: 0,
      };
      state.pilots.push(pilot);
      state.joined++;
    }
    pilot.name = name;
    if (!pilot.connections) pilot.activeSince = now;
    pilot.connections++;
  }
  function leave(id: string, now = Date.now()): void {
    const pilot = state.pilots.find((p) => p.id === id);
    if (!pilot || !pilot.connections) return;
    if (--pilot.connections === 0) {
      pilot.playedMs += Math.max(0, now - pilot.activeSince);
      pilot.activeSince = 0;
    }
  }
  function outcome(id: string, landed: boolean, elapsedMs: number): void {
    const pilot = state.pilots.find((p) => p.id === id);
    if (!pilot) return;
    if (landed) {
      state.landed++;
      pilot.landed++;
      pilot.streak++;
      pilot.bestStreak = Math.max(pilot.bestStreak, pilot.streak);
      pilot.fastestMs = Math.min(pilot.fastestMs ?? Infinity, Math.max(0, elapsedMs));
    } else {
      state.crashed++;
      pilot.crashed++;
      pilot.streak = 0;
    }
  }
  function snapshot(now = Date.now()): SessionStats {
    state.updatedAt = now;
    return structuredClone(state);
  }
  return { state, join, leave, outcome, snapshot };
}
