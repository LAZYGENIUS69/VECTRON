/**
 * Session-scoping tests for the VECTRON server.
 *
 * These tests run the real Express app (imported from ../src/index) on an
 * ephemeral port and exercise it over HTTP — no mocks of the session store.
 * Each test file runs in its own Vitest worker, so the in-memory session
 * store and the rate limiters start fresh per file. Within this file the
 * upload/clone limiter allows 5 requests per 10 minutes per IP, so the
 * file makes at most 3 upload/clone requests in total (2 uploads + 1
 * oversize upload); clone-validation and rate-limit behaviour live in
 * rate-limit.test.ts, which has its own fresh limiter.
 */
import AdmZip from "adm-zip";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";
import {
  GraphTooLargeError,
  clearSessions,
  createSession,
  deleteSession,
  forceExpireSession,
} from "../src/graph-store";
import type { GraphData } from "../src/types/graph";

let server: Server;
let base: string;

// Legacy server ingest is opt-in (VECTRON_SERVER_INGEST=1); these tests
// exercise that route, so enable it for this file's worker.
process.env.VECTRON_SERVER_INGEST = "1";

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

beforeEach(() => {
  clearSessions();
});

function zipWithFiles(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, "utf-8"));
  }
  return zip.toBuffer();
}

async function uploadZip(buffer: Buffer): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: "application/zip" }), "repo.zip");
  return fetch(`${base}/api/upload`, { method: "POST", body: form });
}

describe("session isolation", () => {
  it("A upload then B upload: each session still returns its own graph and files", async () => {
    const resA = await uploadZip(
      zipWithFiles({ "a.js": "export function alpha() { return 1; }\n" }),
    );
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as { sessionId?: string; nodes?: unknown[] };
    expect(typeof bodyA.sessionId).toBe("string");
    expect(Array.isArray(bodyA.nodes)).toBe(true);
    const sessionA = bodyA.sessionId as string;

    const resB = await uploadZip(
      zipWithFiles({ "b.js": "export function beta() { return 2; }\n" }),
    );
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as { sessionId?: string };
    const sessionB = bodyB.sessionId as string;
    expect(sessionB).not.toBe(sessionA);

    // A's files are still A's, even after B uploaded.
    const fileA = await fetch(
      `${base}/api/file?path=a.js&sessionId=${encodeURIComponent(sessionA)}`,
    );
    expect(fileA.status).toBe(200);
    const fileABody = (await fileA.json()) as { content?: string };
    expect(fileABody.content).toContain("alpha");

    // B's session cannot read A's files, and vice versa.
    const cross = await fetch(
      `${base}/api/file?path=a.js&sessionId=${encodeURIComponent(sessionB)}`,
    );
    expect(cross.status).toBe(404);
    const crossB = await fetch(
      `${base}/api/file?path=b.js&sessionId=${encodeURIComponent(sessionA)}`,
    );
    expect(crossB.status).toBe(404);
  });

  it("GET /api/file without a session id is 400, with an unknown id is 404", async () => {
    const resA = await uploadZip(
      zipWithFiles({ "a.js": "export function alpha() { return 1; }\n" }),
    );
    const bodyA = (await resA.json()) as { sessionId?: string };
    const sessionA = bodyA.sessionId as string;

    const noSession = await fetch(`${base}/api/file?path=a.js`);
    expect(noSession.status).toBe(400);

    const unknown = await fetch(
      `${base}/api/file?path=a.js&sessionId=${encodeURIComponent("00000000-0000-4000-8000-000000000000")}`,
    );
    expect(unknown.status).toBe(404);

    // Sanity: the real session still works.
    const ok = await fetch(
      `${base}/api/file?path=a.js&sessionId=${encodeURIComponent(sessionA)}`,
    );
    expect(ok.status).toBe(200);
  });
});

describe("session expiry", () => {
  it("an expired session returns 410 on /api/file and /api/query", async () => {
    const res = await uploadZip(
      zipWithFiles({ "a.js": "export function alpha() { return 1; }\n" }),
    );
    const body = (await res.json()) as { sessionId?: string };
    const sessionId = body.sessionId as string;

    expect(forceExpireSession(sessionId)).toBe(true);

    const file = await fetch(
      `${base}/api/file?path=a.js&sessionId=${encodeURIComponent(sessionId)}`,
    );
    expect(file.status).toBe(410);

    const query = await fetch(`${base}/api/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Vectron-Session": sessionId,
      },
      body: JSON.stringify({ question: "What does alpha do?" }),
    });
    expect(query.status).toBe(410);
  });
});

describe("no size rejection", () => {
  it("an upload with 3,000 files and one oversized file returns a graph plus warnings, never 413", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) {
      files[`file${i}.js`] = `export function f${i}() { return ${i}; }\n`;
    }
    // >2 MB JS file on many short lines: above the 2 MB AST threshold (and not
    // minified), so the import-only fallback runs.
    const lineCount = Math.ceil((3 * 1024 * 1024) / 28) + 10;
    const hugeLines = ["export function huge() { return 1; }"];
    for (let i = 0; i < lineCount; i++) hugeLines.push(`export const v${i} = ${i};`);
    files["src/huge.js"] = hugeLines.join("\n") + "\n";

    const res = await uploadZip(zipWithFiles(files));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId?: string;
      nodes?: Array<{ type: string; filePath: string }>;
      warnings?: string[];
    };
    expect(typeof body.sessionId).toBe("string");
    expect(body.nodes?.filter((n) => n.type === "file").length).toBe(3001);
    expect(Array.isArray(body.warnings)).toBe(true);
    expect(body.warnings?.some((w) => w.includes("src/huge.js"))).toBe(true);
  }, 60_000);

  it("createSession rejects a graph over the node cap without storing it", () => {
    const tooBig = {
      nodes: Array.from({ length: 50_001 }, (_, i) => ({ id: `n${i}` })),
      edges: [],
      crossModuleEdges: 0,
    } as unknown as GraphData;
    expect(() => createSession(tooBig, new Map())).toThrow(GraphTooLargeError);

    const small = {
      nodes: [{ id: "n1" }],
      edges: [],
      crossModuleEdges: 0,
    } as unknown as GraphData;
    const session = createSession(small, new Map());
    expect(session.graph.nodes.length).toBe(1);
    expect(deleteSession(session.id)).toBe(true);
  });
});
