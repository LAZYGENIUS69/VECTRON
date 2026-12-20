/**
 * GET /api/gh-zip streams a public GitHub repository ZIP (local dev route).
 */
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const fetchMock = vi.fn();

vi.mock("node-fetch", () => ({ default: (...args: unknown[]) => fetchMock(...args) }));

import app from "../src/index";

let server: Server;
let base: string;

beforeAll(async () => {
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

function fakeZipResponse(chunks: Uint8Array[]) {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(Buffer.from(chunk));
  stream.end();
  return {
    ok: true,
    status: 200,
    body: stream,
    headers: { get: (name: string) => (name === "content-type" ? "application/zip" : null) },
  };
}

describe("GET /api/gh-zip", () => {
  it("rejects invalid owner or repo names without calling GitHub", async () => {
    fetchMock.mockReset();
    for (const query of ["", "?owner=facebook", "?owner=..&repo=react", "?owner=face%2Fbook&repo=react"]) {
      const res = await fetch(`${base}/api/gh-zip${query}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain("public GitHub repository URL");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("streams the archive and requests the default branch snapshot", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(fakeZipResponse([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]));
    const res = await fetch(`${base}/api/gh-zip?owner=facebook&repo=react`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://github.com/facebook/react/archive/HEAD.zip",
      expect.objectContaining({ redirect: "follow" }),
    );
  });

  it("maps a missing repository to 404", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, body: null, headers: { get: () => null } });
    const res = await fetch(`${base}/api/gh-zip?owner=nope&repo=nope`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("Repository not found");
  });
});
