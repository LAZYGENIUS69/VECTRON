import { randomUUID } from "crypto";
import { GraphData } from "./types/graph";

/**
 * Session-scoped graph store.
 *
 * Previously VECTRON kept a single global currentGraph (plus a global
 * file cache), so one user's upload silently overwrote every other
 * user's graph. Every graph now lives in its own session, keyed by a
 * random UUID, with its own file cache. Sessions expire, are capped in
 * number and in graph size, and are never shared across users.
 */

export const MAX_SESSIONS = 100;
export const MAX_SESSION_NODES = 50_000;
export const MAX_SESSION_EDGES = 150_000;
export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const SESSION_ABSOLUTE_TTL_MS = 60 * 60 * 1000; // 60 minutes
export const SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

/** Thrown by createSession when a graph exceeds the per-session caps. */
export class GraphTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphTooLargeError";
  }
}

export interface VectronSession {
  id: string;
  graph: GraphData;
  files: Map<string, string>;
  createdAt: number;
  lastUsedAt: number;
}

const sessions = new Map<string, VectronSession>();
// Tombstones for sessions that expired (not explicitly deleted), so
// callers can distinguish 410 Gone (expired) from 404 (never existed).
const expiredSessionIds = new Map<string, number>();

function isExpired(session: VectronSession, now = Date.now()): boolean {
  return (
    now - session.lastUsedAt > SESSION_IDLE_TTL_MS ||
    now - session.createdAt > SESSION_ABSOLUTE_TTL_MS
  );
}

function markExpired(id: string, now = Date.now()): void {
  sessions.delete(id);
  expiredSessionIds.set(id, now);
}

export type SessionLookup =
  | { status: "active"; session: VectronSession }
  | { status: "expired" }
  | { status: "missing" };

export function lookupSession(id: string): SessionLookup {
  const session = sessions.get(id);
  if (!session) {
    return expiredSessionIds.has(id) ? { status: "expired" } : { status: "missing" };
  }
  if (isExpired(session)) {
    markExpired(id);
    return { status: "expired" };
  }
  return { status: "active", session };
}

export function getSession(id: string): VectronSession | undefined {
  const result = lookupSession(id);
  return result.status === "active" ? result.session : undefined;
}

export function hasSession(id: string): boolean {
  return lookupSession(id).status === "active";
}

export function createSession(graph: GraphData, files: Map<string, string>): VectronSession {
  if (graph.nodes.length > MAX_SESSION_NODES || graph.edges.length > MAX_SESSION_EDGES) {
    throw new GraphTooLargeError(
      `Graph is too large: ${graph.nodes.length} nodes / ${graph.edges.length} edges ` +
        `(limit ${MAX_SESSION_NODES} nodes / ${MAX_SESSION_EDGES} edges). ` +
        `Try a smaller repository.`,
    );
  }

  sweepExpired();

  if (sessions.size >= MAX_SESSIONS) {
    // Evict the least-recently-used live session rather than refusing
    // new work outright.
    let oldest: VectronSession | undefined;
    for (const candidate of sessions.values()) {
      if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) {
        oldest = candidate;
      }
    }
    if (oldest) {
      sessions.delete(oldest.id);
      console.log(`[GraphStore] Evicted oldest session ${oldest.id} (session cap reached)`);
    }
  }

  const now = Date.now();
  const session: VectronSession = {
    id: randomUUID(),
    graph,
    files,
    createdAt: now,
    lastUsedAt: now,
  };
  sessions.set(session.id, session);
  console.log(
    `[GraphStore] Session ${session.id} created: ${graph.nodes.length} nodes, ${graph.edges.length} edges`,
  );
  return session;
}

export function touchSession(id: string): boolean {
  const session = sessions.get(id);
  if (!session || isExpired(session)) {
    if (session) markExpired(id);
    return false;
  }
  session.lastUsedAt = Date.now();
  return true;
}

export function deleteSession(id: string): boolean {
  return sessions.delete(id);
}

/** Delete every expired session. Returns the number removed. */
export function sweepExpired(now = Date.now()): number {
  let removed = 0;
  for (const [id, session] of sessions) {
    if (isExpired(session, now)) {
      markExpired(id, now);
      removed++;
    }
  }
  // Expired-session tombstones are only useful for a bounded window;
  // after 24h an expired id reports as missing (404) instead of 410.
  for (const [id, expiredAt] of expiredSessionIds) {
    if (now - expiredAt > 24 * 60 * 60 * 1000) {
      expiredSessionIds.delete(id);
    }
  }
  return removed;
}

/**
 * Test helper: force a session to be expired on its next lookup, so
 * tests can assert the 410 path without waiting 30 minutes.
 */
export function forceExpireSession(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  session.lastUsedAt = Date.now() - SESSION_IDLE_TTL_MS - 1000;
  return true;
}

/** Test helper: drop every live session and every tombstone. */
export function clearSessions(): void {
  sessions.clear();
  expiredSessionIds.clear();
}

export function liveSessionCount(): number {
  sweepExpired();
  return sessions.size;
}

/** Start the background sweeper. Call once, from the main process only. */
export function startSessionSweeper(): NodeJS.Timeout {
  const timer = setInterval(() => {
    const removed = sweepExpired();
    if (removed > 0) {
      console.log(`[GraphStore] Swept ${removed} expired session(s)`);
    }
  }, SESSION_SWEEP_INTERVAL_MS);
  if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  return timer;
}
