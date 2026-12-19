/**
 * Legacy server ingest must be off unless VECTRON_SERVER_INGEST=1.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";

let server: Server;
let base: string;

beforeAll(async () => {
  delete process.env.VECTRON_SERVER_INGEST;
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

describe("server ingest gate", () => {
  it("POST /api/upload is 404 when VECTRON_SERVER_INGEST is not 1", async () => {
    const form = new FormData();
    form.append("file", new Blob(["not a zip"], { type: "application/zip" }), "repo.zip");
    const res = await fetch(`${base}/api/upload`, { method: "POST", body: form });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("disabled");
  });

  it("POST /api/clone is 404 when VECTRON_SERVER_INGEST is not 1", async () => {
    const res = await fetch(`${base}/api/clone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ githubUrl: "https://github.com/owner/repo" }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("disabled");
  });
});
