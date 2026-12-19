import type { NextFunction, Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { lookupSession } from "./graph-store";

/**
 * Rate limits and cost quotas.
 *
 * - In-memory express-rate-limit instances are the first line for every
 *   limited route.
 * - Redis fixed-window counters are used ONLY on heavy routes (publish,
 *   zip proxy, LLM) and only when UPSTASH_REDIS_REST_URL / _TOKEN are set.
 *   Without those env vars the counters fall back to memory and a single
 *   warning is logged at startup.
 * - A fixed-window increment costs one HTTP request and at most 2 Redis
 *   commands: INCR + EXPIRE NX sent in one Upstash pipeline. Reads cost 1
 *   command (GET).
 */

const UPSTASH_TIMEOUT_MS = 2500;

function redisConfig(): { url: string; token: string } | null {
  const url = (process.env.UPSTASH_REDIS_REST_URL ?? "").trim().replace(/\/$/, "");
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN ?? "").trim();
  if (!url || !token) return null;
  return { url, token };
}

export function redisCountersEnabled(): boolean {
  return redisConfig() !== null;
}

let warnedMissingRedis = false;
let warnedRedisFailure = false;
let warnedTurnstileOff = false;
let warnedTurnstileSiteKey = false;
let warnedTrustProxyOff = false;

export function isTrustProxyOff(): boolean {
  const value = (process.env.TRUST_PROXY_HOPS ?? "1").trim().toLowerCase();
  return value === "0" || value === "false" || value === "off";
}

/** Log startup warnings once. Call after dotenv has loaded. */
export function logSecurityStartupWarnings(): void {
  if (!redisConfig() && !warnedMissingRedis) {
    warnedMissingRedis = true;
    console.warn(
      "[RateLimit] UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set. " +
        "Heavy-route counters use in-memory fallback only; limits are per server instance.",
    );
  }
  const hasTurnstileSecret = Boolean((process.env.TURNSTILE_SECRET_KEY ?? "").trim());
  const hasTurnstileSiteKey = Boolean((process.env.VITE_TURNSTILE_SITE_KEY ?? "").trim());
  if (!hasTurnstileSecret && !warnedTurnstileOff) {
    warnedTurnstileOff = true;
    console.warn("[Turnstile] TURNSTILE_SECRET_KEY is not set. Turnstile checks are disabled.");
  }
  if (hasTurnstileSecret && !hasTurnstileSiteKey && !warnedTurnstileSiteKey) {
    warnedTurnstileSiteKey = true;
    console.warn(
      "[Turnstile] TURNSTILE_SECRET_KEY is set but VITE_TURNSTILE_SITE_KEY is not. " +
        "The client sends no token, so guarded requests will fail with 403. Set both keys together " +
        "and rebuild the client.",
    );
  }
  if (isTrustProxyOff() && !warnedTrustProxyOff) {
    warnedTrustProxyOff = true;
    console.warn("[RateLimit] Trust proxy is disabled (TRUST_PROXY_HOPS=0). req.ip is the socket address.");
  }
}

// ---------------------------------------------------------------------------
// Client identity
// ---------------------------------------------------------------------------

export function getClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || "0.0.0.0";
  try {
    return ipKeyGenerator(raw);
  } catch {
    return raw;
  }
}

export function getRequestSessionId(req: Request): string | undefined {
  const header = req.header("x-vectron-session");
  if (typeof header === "string" && header.trim()) return header.trim();
  const body = req.body as { sessionId?: unknown } | undefined;
  if (body && typeof body.sessionId === "string" && body.sessionId.trim()) {
    return body.sessionId.trim();
  }
  const query = req.query.sessionId;
  if (typeof query === "string" && query.trim()) return query.trim();
  return undefined;
}

/**
 * Session-aware key: use the session id only when the store confirms it is
 * active. A made-up UUID per request falls back to the IP bucket, so fake
 * sessions cannot create fresh buckets.
 */
export function sessionOrIpKey(req: Request): string {
  const sessionId = getRequestSessionId(req);
  if (sessionId && lookupSession(sessionId).status === "active") {
    return `session:${sessionId}`;
  }
  return `ip:${getClientIp(req)}`;
}

export function subjectForQuota(req: Request): string {
  return sessionOrIpKey(req);
}

/**
 * True when the request carries a usable BYOK config (user's own API key).
 * BYOK calls are paid by the user, so they do not use the server LLM token
 * budget. Mirrors normalizeLLMConfig in index.ts: provider must be a known
 * non-"auto" provider, apiKey must be set, and "custom" needs a model.
 */
export function isByokRequest(req: Request): boolean {
  const body = req.body as { llmConfig?: unknown } | undefined;
  const config = body?.llmConfig as
    | { provider?: unknown; apiKey?: unknown; model?: unknown }
    | null
    | undefined;
  if (!config || typeof config !== "object") return false;
  const provider = typeof config.provider === "string" ? config.provider.trim().toLowerCase() : "";
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  if (!apiKey) return false;
  if (!["openai", "anthropic", "groq", "cerebras", "custom"].includes(provider)) return false;
  if (provider === "custom") {
    const model = typeof config.model === "string" ? config.model.trim() : "";
    if (!model) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// In-memory limiters (first line)
// ---------------------------------------------------------------------------

export const uploadCloneLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? "0.0.0.0")}`,
  message: { error: "Too many upload/clone requests. Try again in 10 minutes." },
});

export const llmLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  // Session id only when the store confirms it is active; fake UUIDs share
  // the IP bucket. ipKeyGenerator normalizes IPv6 subnets.
  keyGenerator: (req) => {
    const sid = getRequestSessionId(req);
    if (sid && lookupSession(sid).status === "active") {
      return `session:${sid}`;
    }
    return `ip:${ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? "0.0.0.0")}`;
  },
  message: { error: "Too many AI requests. Try again in a minute." },
});

export const fileLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => {
    const sid = getRequestSessionId(req);
    if (sid && lookupSession(sid).status === "active") {
      return `session:${sid}`;
    }
    return `ip:${ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? "0.0.0.0")}`;
  },
  message: { error: "Too many file requests. Try again in a minute." },
});

// ---------------------------------------------------------------------------
// Fixed-window counters (Redis when configured, memory otherwise)
// ---------------------------------------------------------------------------

async function upstash(
  config: { url: string; token: string },
  command: Array<string | number>,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTASH_TIMEOUT_MS);
  try {
    const res = await fetch(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Upstash HTTP ${res.status}`);
    }
    const data = (await res.json()) as { result?: unknown; error?: string };
    if (data.error) throw new Error(data.error);
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

interface PipelineReply {
  result?: unknown[];
  error?: string;
}

/**
 * Send several commands in one Upstash HTTP request (/pipeline endpoint).
 * The response is an array in command order; an item with an `error` field
 * marks a failed command.
 */
async function upstashPipeline(
  config: { url: string; token: string },
  commands: Array<Array<string | number>>,
): Promise<unknown[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTASH_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Upstash HTTP ${res.status}`);
    }
    const data = (await res.json()) as PipelineReply;
    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.result)) throw new Error("Upstash pipeline returned no results");
    for (const item of data.result) {
      if (item && typeof item === "object" && "error" in item) {
        throw new Error(String((item as { error: unknown }).error));
      }
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

interface WindowEntry {
  count: number;
  expiresAt: number;
}

const memoryWindows = new Map<string, WindowEntry>();

function memoryWindowGet(key: string, now: number): WindowEntry | null {
  const entry = memoryWindows.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    memoryWindows.delete(key);
    return null;
  }
  return entry;
}

function sweepMemoryWindows(now: number): void {
  if (memoryWindows.size < 5000) return;
  for (const [key, entry] of memoryWindows) {
    if (entry.expiresAt <= now) memoryWindows.delete(key);
  }
}

export interface QuotaResult {
  allowed: boolean;
  count: number;
  limit: number;
  retryAfterSec: number;
  backend: "redis" | "memory";
}

function windowInfo(now: number, windowMs: number): { bucket: number; retryAfterSec: number } {
  const bucket = Math.floor(now / windowMs);
  const end = (bucket + 1) * windowMs;
  return { bucket, retryAfterSec: Math.max(1, Math.ceil((end - now) / 1000)) };
}

/**
 * Increment a fixed-window counter. Cost: 1 HTTP request, 2 Redis commands
 * (INCR + EXPIRE NX in one pipeline). EXPIRE NX sets the TTL only when the
 * key has none, so the window end does not move on later hits.
 */
export async function consumeFixedWindow(
  scope: string,
  subject: string,
  limit: number,
  windowMs: number,
): Promise<QuotaResult> {
  const now = Date.now();
  const { bucket, retryAfterSec } = windowInfo(now, windowMs);
  const key = `vectron:rl:${scope}:${subject}:${bucket}`;
  const config = redisConfig();

  if (config) {
    try {
      const results = await upstashPipeline(config, [
        ["INCR", key],
        ["EXPIRE", key, retryAfterSec, "NX"],
      ]);
      const count = Number(results[0]);
      return {
        allowed: count <= limit,
        count,
        limit,
        retryAfterSec,
        backend: "redis",
      };
    } catch (error) {
      if (!warnedRedisFailure) {
        warnedRedisFailure = true;
        console.warn(
          `[RateLimit] Redis counter failed (${error instanceof Error ? error.name : "error"}); using memory fallback.`,
        );
      }
    }
  }

  sweepMemoryWindows(now);
  const existing = memoryWindowGet(key, now);
  const entry: WindowEntry = existing ?? { count: 0, expiresAt: now + retryAfterSec * 1000 };
  entry.count += 1;
  memoryWindows.set(key, entry);
  return {
    allowed: entry.count <= limit,
    count: entry.count,
    limit,
    retryAfterSec,
    backend: "memory",
  };
}

/** Read a fixed-window counter without incrementing it. 1 Redis command. */
export async function readFixedWindow(
  scope: string,
  subject: string,
  windowMs: number,
): Promise<{ count: number; retryAfterSec: number; backend: "redis" | "memory" }> {
  const now = Date.now();
  const { bucket, retryAfterSec } = windowInfo(now, windowMs);
  const key = `vectron:rl:${scope}:${subject}:${bucket}`;
  const config = redisConfig();

  if (config) {
    try {
      const value = await upstash(config, ["GET", key]);
      const count = value === null || value === undefined ? 0 : Number(value);
      return { count: Number.isFinite(count) ? count : 0, retryAfterSec, backend: "redis" };
    } catch (error) {
      if (!warnedRedisFailure) {
        warnedRedisFailure = true;
        console.warn(
          `[RateLimit] Redis counter failed (${error instanceof Error ? error.name : "error"}); using memory fallback.`,
        );
      }
    }
  }

  const entry = memoryWindowGet(key, now);
  return { count: entry?.count ?? 0, retryAfterSec, backend: "memory" };
}

/**
 * Add to a fixed-window counter. Cost: 1 HTTP request, 2 Redis commands
 * (INCRBY + EXPIRE NX in one pipeline).
 */
export async function addToFixedWindow(
  scope: string,
  subject: string,
  amount: number,
  windowMs: number,
): Promise<{ total: number; retryAfterSec: number; backend: "redis" | "memory" }> {
  const now = Date.now();
  const { bucket, retryAfterSec } = windowInfo(now, windowMs);
  const key = `vectron:rl:${scope}:${subject}:${bucket}`;
  const config = redisConfig();
  const safeAmount = Math.max(0, Math.round(amount));

  if (config) {
    try {
      const results = await upstashPipeline(config, [
        ["INCRBY", key, safeAmount],
        ["EXPIRE", key, retryAfterSec, "NX"],
      ]);
      const total = Number(results[0]);
      return { total, retryAfterSec, backend: "redis" };
    } catch (error) {
      if (!warnedRedisFailure) {
        warnedRedisFailure = true;
        console.warn(
          `[RateLimit] Redis counter failed (${error instanceof Error ? error.name : "error"}); using memory fallback.`,
        );
      }
    }
  }

  sweepMemoryWindows(now);
  const existing = memoryWindowGet(key, now);
  const entry: WindowEntry = existing ?? { count: 0, expiresAt: now + retryAfterSec * 1000 };
  entry.count += safeAmount;
  memoryWindows.set(key, entry);
  return { total: entry.count, retryAfterSec, backend: "memory" };
}

function envLimit(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sendQuotaExceeded(res: Response, retryAfterSec: number, message: string): void {
  res.setHeader("Retry-After", String(retryAfterSec));
  res.status(429).json({ error: message, retryAfterSec });
}

// ---------------------------------------------------------------------------
// Heavy-route quotas
// ---------------------------------------------------------------------------

const PUBLISH_WINDOW_MS = 24 * 60 * 60 * 1000;
const PROXY_BANDWIDTH_WINDOW_MS = 60 * 60 * 1000;
export const LLM_TOKEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Publish quota: per IP per day (upload + clone). 2 Redis commands max. */
export async function publishQuota(req: Request, res: Response, next: NextFunction): Promise<void> {
  const limit = envLimit("PUBLISH_DAILY_LIMIT", 20);
  const result = await consumeFixedWindow("publish", `ip:${getClientIp(req)}`, limit, PUBLISH_WINDOW_MS);
  if (!result.allowed) {
    sendQuotaExceeded(
      res,
      result.retryAfterSec,
      "Daily publish limit reached. Try again later or reuse an existing session.",
    );
    return;
  }
  next();
}

export function llmDailyTokenLimit(): number {
  return envLimit("LLM_DAILY_TOKEN_LIMIT", 200_000);
}

/**
 * Check the per-session daily LLM token budget. 1 Redis command (GET).
 * BYOK requests (user's own API key) skip the server budget.
 */
export async function llmTokenBudget(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (isByokRequest(req)) {
    next();
    return;
  }
  const limit = llmDailyTokenLimit();
  const subject = subjectForQuota(req);
  const { count, retryAfterSec } = await readFixedWindow("llm-tokens", subject, LLM_TOKEN_WINDOW_MS);
  if (count >= limit) {
    sendQuotaExceeded(
      res,
      retryAfterSec,
      "Daily AI token budget reached for this session. Try again later.",
    );
    return;
  }
  next();
}

/** Record estimated LLM tokens used (prompt + completion chars / 4). BYOK requests are not counted. */
export async function recordLlmTokens(req: Request, inputChars: number, outputChars: number): Promise<void> {
  try {
    if (isByokRequest(req)) return;
    const tokens = Math.ceil(Math.max(0, inputChars + outputChars) / 4);
    if (tokens === 0) return;
    await addToFixedWindow("llm-tokens", subjectForQuota(req), tokens, LLM_TOKEN_WINDOW_MS);
  } catch {
    // Usage accounting must never fail a user response.
  }
}

export function proxyBandwidthPerHour(): number {
  return envLimit("PROXY_BANDWIDTH_BYTES_PER_HOUR", 250 * 1024 * 1024);
}

/** Reserve proxy bandwidth budget (for the Phase A gh-zip proxy). */
export async function consumeProxyBandwidth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const result = await consumeFixedWindow(
    "proxy-bandwidth-requests",
    `ip:${getClientIp(req)}`,
    envLimit("PROXY_REQUESTS_PER_HOUR", 20),
    PROXY_BANDWIDTH_WINDOW_MS,
  );
  if (!result.allowed) {
    sendQuotaExceeded(res, result.retryAfterSec, "Proxy download limit reached. Try again later.");
    return;
  }
  next();
}

/** Record bytes streamed through the zip proxy (Phase A). 1-2 Redis commands. */
export async function recordProxyBandwidth(req: Request, bytes: number): Promise<void> {
  if (bytes <= 0) return;
  await addToFixedWindow(
    "proxy-bandwidth",
    `ip:${getClientIp(req)}`,
    bytes,
    PROXY_BANDWIDTH_WINDOW_MS,
  ).catch(() => undefined);
}

export async function isProxyBandwidthExceeded(req: Request): Promise<boolean> {
  const { count } = await readFixedWindow(
    "proxy-bandwidth",
    `ip:${getClientIp(req)}`,
    PROXY_BANDWIDTH_WINDOW_MS,
  );
  return count >= proxyBandwidthPerHour();
}

/** Test helper: reset the in-memory fallback windows. */
export function clearMemoryWindows(): void {
  memoryWindows.clear();
}
