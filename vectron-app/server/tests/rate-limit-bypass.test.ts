/**
 * S1: a fake session UUID per request must not create a new rate-limit
 * bucket. The LLM limiter (30 requests/minute) keys on the session only
 * when the session store confirms it is active; otherwise the IP is used.
 */
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";
import { clearSessions, createSession } from "../src/graph-store";
import type { GraphData } from "../src/types/graph";

let server: Server;
let base: string;

beforeAll(async () => {
  clearSessions();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function nodeSummary(sessionId: string, nodeId = "missing"): Promise<number> {
  const res = await fetch(`${base}/api/node-summary`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Vectron-Session": sessionId,
    },
    body: JSON.stringify({ nodeId, label: "x", type: "function" }),
  });
  await res.text().catch(() => undefined);
  return res.status;
}

describe("rate-limit bypass with fake session ids", () => {
  it("shares one IP bucket across 31 different fake UUIDs", async () => {
    for (let i = 0; i < 30; i += 1) {
      const status = await nodeSummary(randomUUID());
      expect(status, `request ${i + 1}`).toBe(404);
    }
    // 31st request with a brand new fake UUID is still limited.
    expect(await nodeSummary(randomUUID())).toBe(429);
  });

  it("gives a real, active session its own bucket", async () => {
    const graph = {
      nodes: [{ id: "n1", label: "alpha", type: "function", fileId: "a.js", filePath: "a.js", centrality: 0, module: "root" }],
      edges: [],
      crossModuleEdges: 0,
    } as unknown as GraphData;
    const session = createSession(graph, new Map());

    // The anonymous IP bucket is already exhausted from the previous test.
    // A confirmed session is keyed separately, so it reaches the handler.
    const status = await nodeSummary(session.id, "does-not-exist");
    expect(status).toBe(404);
  });
});
