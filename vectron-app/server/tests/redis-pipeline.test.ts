/**
 * Fixed-window increments use one Upstash pipeline request:
 * [["INCR", key], ["EXPIRE", key, ttl, "NX"]] (or INCRBY).
 * This test stubs fetch and checks the request shape and command count.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  addToFixedWindow,
  clearMemoryWindows,
  consumeFixedWindow,
  readFixedWindow,
} from "../src/rate-limit";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

beforeAll(() => {
  process.env.UPSTASH_REDIS_REST_URL = "https://example-upstash.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  clearMemoryWindows();
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

function stubFetch(results: unknown[]): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ result: results }),
  }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("Upstash pipeline counters", () => {
  it("sends INCR + EXPIRE NX in one pipeline request", async () => {
    const fetchMock = stubFetch([3, 0]);

    const result = await consumeFixedWindow("test-publish", "ip:1.2.3.4", 5, 60_000);

    expect(result).toMatchObject({ allowed: true, count: 3, limit: 5, backend: "redis" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example-upstash.test/pipeline");
    const commands = JSON.parse(String(init.body)) as unknown[][];
    expect(commands).toHaveLength(2);
    expect(commands[0][0]).toBe("INCR");
    expect(commands[1][0]).toBe("EXPIRE");
    expect(commands[1][1]).toBe(commands[0][1]);
    expect(commands[1][3]).toBe("NX");
  });

  it("sends INCRBY + EXPIRE NX in one pipeline request for token budgets", async () => {
    const fetchMock = stubFetch([250, 0]);

    const result = await addToFixedWindow("test-tokens", "ip:1.2.3.4", 250, 60_000);

    expect(result).toMatchObject({ total: 250, backend: "redis" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example-upstash.test/pipeline");
    const commands = JSON.parse(String(init.body)) as unknown[][];
    expect(commands.map((command) => command[0])).toEqual(["INCRBY", "EXPIRE"]);
    expect(commands[1][3]).toBe("NX");
  });

  it("reads a counter with one GET request", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: "42" }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await readFixedWindow("test-tokens", "ip:1.2.3.4", 60_000);

    expect(result).toMatchObject({ count: 42, backend: "redis" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://example-upstash.test");
  });

  it("falls back to memory when a pipeline command returns an error", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: [{ error: "ERR syntax error" }, { error: "ERR syntax error" }] }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    clearMemoryWindows();

    const result = await consumeFixedWindow("test-fallback", "ip:9.9.9.9", 5, 60_000);

    expect(result).toMatchObject({ allowed: true, count: 1, backend: "memory" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
