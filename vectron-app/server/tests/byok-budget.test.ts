/**
 * BYOK requests use the user's own API key, so they must not use the server
 * LLM_DAILY_TOKEN_LIMIT budget: neither the pre-check nor the token record.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import {
  addToFixedWindow,
  clearMemoryWindows,
  getClientIp,
  LLM_TOKEN_WINDOW_MS,
  llmTokenBudget,
  readFixedWindow,
  recordLlmTokens,
  subjectForQuota,
} from "../src/rate-limit";

const originalEnv = { ...process.env };

beforeAll(() => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  clearMemoryWindows();
});

afterAll(() => {
  process.env = originalEnv;
});

function makeReq(body: unknown): Request {
  return {
    body,
    query: {},
    ip: "203.0.113.10",
    socket: { remoteAddress: "203.0.113.10" },
    header: () => undefined,
  } as unknown as Request;
}

function makeRes(): { res: Response; statusCode: () => number; headers: Map<string, string> } {
  const headers = new Map<string, string>();
  let status = 200;
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    status(code: number) {
      status = code;
      return res;
    },
    json() {
      return res;
    },
  } as unknown as Response;
  return { res, statusCode: () => status, headers };
}

const BYOK_BODY = {
  question: "q",
  llmConfig: { provider: "openai", apiKey: "sk-user-key", model: "gpt-4o" },
};

describe("BYOK and the daily LLM token budget", () => {
  it("lets a BYOK request pass even when the budget is already spent", async () => {
    process.env.LLM_DAILY_TOKEN_LIMIT = "10";
    const req = makeReq(BYOK_BODY);
    await addToFixedWindow("llm-tokens", subjectForQuota(req), 1000, LLM_TOKEN_WINDOW_MS);

    const { res, statusCode } = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    await llmTokenBudget(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(statusCode()).toBe(200);
  });

  it("blocks a non-BYOK request when the budget is already spent", async () => {
    process.env.LLM_DAILY_TOKEN_LIMIT = "10";
    const req = makeReq({ question: "q" });
    await addToFixedWindow("llm-tokens", subjectForQuota(req), 1000, LLM_TOKEN_WINDOW_MS);

    const { res, statusCode, headers } = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    await llmTokenBudget(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(statusCode()).toBe(429);
    expect(headers.get("retry-after")).toBeTruthy();
  });

  it("does not count a BYOK request that lacks a usable key or model", async () => {
    process.env.LLM_DAILY_TOKEN_LIMIT = "10";
    const noKey = makeReq({
      question: "q",
      llmConfig: { provider: "openai", apiKey: "", model: "gpt-4o" },
    });
    const customNoModel = makeReq({
      question: "q",
      llmConfig: { provider: "custom", apiKey: "sk-user-key", model: "" },
    });
    await addToFixedWindow("llm-tokens", subjectForQuota(noKey), 1000, LLM_TOKEN_WINDOW_MS);

    for (const req of [noKey, customNoModel]) {
      const { res, statusCode } = makeRes();
      const next = vi.fn() as unknown as NextFunction;
      await llmTokenBudget(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(statusCode()).toBe(429);
    }
  });
});

describe("recordLlmTokens", () => {
  it("does not add tokens for a BYOK request, but does for a server-key request", async () => {
    process.env.LLM_DAILY_TOKEN_LIMIT = "200000";
    clearMemoryWindows();

    const byokReq = makeReq(BYOK_BODY);
    const subject = subjectForQuota(byokReq);
    await recordLlmTokens(byokReq, 40_000, 40_000);
    expect((await readFixedWindow("llm-tokens", subject, LLM_TOKEN_WINDOW_MS)).count).toBe(0);

    const serverReq = makeReq({ question: "q" });
    await recordLlmTokens(serverReq, 40_000, 40_000);
    expect((await readFixedWindow("llm-tokens", subject, LLM_TOKEN_WINDOW_MS)).count).toBe(20_000);
  });
});

describe("Turnstile startup warning", () => {
  it("warns when TURNSTILE_SECRET_KEY is set without VITE_TURNSTILE_SITE_KEY", async () => {
    vi.resetModules();
    process.env.TURNSTILE_SECRET_KEY = "server-secret";
    delete process.env.VITE_TURNSTILE_SITE_KEY;

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const mod = await import("../src/rate-limit");
      mod.logSecurityStartupWarnings();
      const messages = warn.mock.calls.map((call) => call.map(String).join(" "));
      expect(
        messages.some(
          (message) =>
            message.includes("VITE_TURNSTILE_SITE_KEY") && message.includes("TURNSTILE_SECRET_KEY"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("client IP helper sanity", () => {
  it("is stable for the mock request", () => {
    expect(getClientIp(makeReq({}))).toBe("203.0.113.10");
  });
});
