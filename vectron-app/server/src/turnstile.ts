import type { NextFunction, Request, Response } from "express";
import { getClientIp } from "./rate-limit";

/**
 * Cloudflare Turnstile verification for heavy routes (publish, zip proxy,
 * LLM). Env-guarded: when TURNSTILE_SECRET_KEY is not set (local dev), every
 * request passes. When it is set, a valid token is required.
 */

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 5000;

export function isTurnstileEnabled(): boolean {
  return Boolean((process.env.TURNSTILE_SECRET_KEY ?? "").trim());
}

export function getTurnstileToken(req: Request): string | undefined {
  for (const headerName of ["cf-turnstile-response", "x-turnstile-token"]) {
    const value = req.header(headerName);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const body = req.body as Record<string, unknown> | undefined;
  if (body) {
    for (const field of ["cf-turnstile-response", "turnstileToken"]) {
      const value = body[field];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  const query = req.query["cf-turnstile-response"];
  if (typeof query === "string" && query.trim()) return query.trim();
  return undefined;
}

export async function verifyTurnstileToken(
  token: string,
  remoteIp: string,
  options: { secret?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; skipped?: boolean; errorCodes?: string[] }> {
  const secret = (options.secret ?? process.env.TURNSTILE_SECRET_KEY ?? "").trim();
  if (!secret) return { ok: true, skipped: true };

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    const form = new URLSearchParams();
    form.set("secret", secret);
    form.set("response", token);
    if (remoteIp) form.set("remoteip", remoteIp);
    const res = await fetchImpl(VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, errorCodes: [`http-${res.status}`] };
    const data = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
    return { ok: data.success === true, errorCodes: data["error-codes"] };
  } catch {
    return { ok: false, errorCodes: ["verification-error"] };
  } finally {
    clearTimeout(timer);
  }
}

export async function turnstileGuard(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!isTurnstileEnabled()) {
    next();
    return;
  }
  const token = getTurnstileToken(req);
  if (!token) {
    res.status(403).json({
      error: "Turnstile token is required for this request.",
      code: "TURNSTILE_REQUIRED",
    });
    return;
  }
  const result = await verifyTurnstileToken(token, getClientIp(req));
  if (!result.ok) {
    res.status(403).json({
      error: "Turnstile verification failed. Refresh the page and try again.",
      code: "TURNSTILE_FAILED",
    });
    return;
  }
  next();
}
