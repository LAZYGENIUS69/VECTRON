/**
 * Rate-limit and clone-validation tests for the VECTRON server.
 *
 * Runs in its own Vitest worker, so the upload/clone limiter (5 requests
 * per 10 minutes per IP) starts fresh here. The first five requests are
 * invalid clone URLs — each must be rejected with 400 by validation, not
 * by the limiter — and the sixth identical request must be rejected with
 * 429 by the limiter. No network access is needed: parseGitHubRepo fails
 * before any download is attempted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";
import { clearSessions } from "../src/graph-store";

let server: Server;
let base: string;

// Legacy server ingest is opt-in (VECTRON_SERVER_INGEST=1); enable it so the
// clone route runs its validation and rate limiter as before.
process.env.VECTRON_SERVER_INGEST = "1";

beforeAll(async () => {
  clearSessions();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

async function clone(githubUrl: string): Promise<number> {
  const res = await fetch(`${base}/api/clone`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ githubUrl }),
  });
  await res.text().catch(() => undefined);
  return res.status;
}

describe("clone validation", () => {
  it("rejects non-GitHub and non-HTTPS URLs with 400", async () => {
    expect(await clone("https://example.com/some/repo")).toBe(400);
    expect(await clone("http://github.com/owner/repo")).toBe(400);
    expect(await clone("not-a-url")).toBe(400);
    expect(await clone("https://github.com/only-one-part")).toBe(400);
    expect(await clone("")).toBe(400);
  });
});

describe("upload/clone rate limit", () => {
  it("returns 429 once the 5-requests-per-10-minutes budget is spent", async () => {
    // The five validation requests above already spent this IP's budget
    // in this worker, so the very next clone request must be limited.
    expect(await clone("https://example.com/some/repo")).toBe(429);
  });
});
