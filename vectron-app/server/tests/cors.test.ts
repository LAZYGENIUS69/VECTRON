/**
 * S6: CORS uses an explicit origin allowlist (no wildcard, no
 * *.vercel.app regex, no Railway domain).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function healthWithOrigin(origin?: string): Promise<Response> {
  return fetch(`${base}/health`, {
    headers: origin ? { Origin: origin } : undefined,
  });
}

describe("CORS allowlist", () => {
  it("allows the production origin and localhost dev origin", async () => {
    for (const origin of ["https://vectron-app.vercel.app", "http://localhost:5173"]) {
      const res = await healthWithOrigin(origin);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    }
  });

  it("rejects other vercel.app subdomains and unknown origins", async () => {
    for (const origin of [
      "https://evil.vercel.app",
      "https://vectron-app-preview.vercel.app",
      "https://vectron-app.vercel.app.evil.example",
      "https://evil.example",
    ]) {
      const res = await healthWithOrigin(origin);
      expect(res.status, origin).toBe(200);
      expect(res.headers.get("access-control-allow-origin"), origin).toBeNull();
    }
  });

  it("allows requests without an Origin header", async () => {
    const res = await healthWithOrigin();
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
