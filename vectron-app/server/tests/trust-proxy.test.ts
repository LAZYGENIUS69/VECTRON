/**
 * S2: trust proxy handling. Behind Vercel the client IP is in
 * X-Forwarded-For; with `trust proxy` set to the hop count, req.ip follows
 * it and rate-limit buckets are per real client IP.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";

let server: Server;
let base: string;

// Legacy server ingest is opt-in (VECTRON_SERVER_INGEST=1); enable it so the
// clone route validation runs as before.
process.env.VECTRON_SERVER_INGEST = "1";

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function invalidClone(forwardedFor?: string): Promise<number> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (forwardedFor) headers["X-Forwarded-For"] = forwardedFor;
  const res = await fetch(`${base}/api/clone`, {
    method: "POST",
    headers,
    body: JSON.stringify({ githubUrl: "https://example.com/not-github" }),
  });
  await res.text().catch(() => undefined);
  return res.status;
}

describe("trust proxy", () => {
  it("is configured with a numeric hop count", () => {
    expect(app.get("trust proxy")).toBe(1);
  });

  it("keys the upload/clone limiter on the forwarded client IP", async () => {
    for (let i = 0; i < 5; i += 1) {
      expect(await invalidClone("203.0.113.10"), `request ${i + 1}`).toBe(400);
    }
    // Same forwarded IP: bucket is spent.
    expect(await invalidClone("203.0.113.10")).toBe(429);
    // Different forwarded IP: separate bucket, validation error again.
    expect(await invalidClone("203.0.113.20")).toBe(400);
    // No forwarded header: socket IP has its own bucket.
    expect(await invalidClone()).toBe(400);
  });
});
