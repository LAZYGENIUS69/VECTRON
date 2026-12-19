/**
 * S4: request content must never be written to logs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../src/index";

let server: Server;
let base: string;
const originalEnv = { ...process.env };

beforeAll(async () => {
  for (const key of ["GROQ_API_KEY", "CEREBRAS_API_KEY", "GLM_API_KEY"]) {
    delete process.env[key];
  }
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  process.env = originalEnv;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("log content", () => {
  it("does not log the question, graph labels or file paths", async () => {
    const questionSentinel = "SENTINEL_QUESTION_7f3a9c";
    const labelSentinel = "SENTINEL_LABEL_b1e2d4";
    const pathSentinel = "sentinel/secret_path_b1e2d4.ts";

    const captured: string[] = [];
    const spies = (["log", "warn", "error", "info"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        captured.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
      }),
    );

    try {
      const res = await fetch(`${base}/api/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: questionSentinel,
          graphData: {
            nodes: [
              {
                id: "n1",
                label: labelSentinel,
                type: "function",
                fileId: pathSentinel,
                filePath: pathSentinel,
                centrality: 0,
                module: "sentinel",
              },
            ],
            edges: [],
            crossModuleEdges: 0,
          },
        }),
      });
      await res.text();
      expect(res.status).toBe(500);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }

    const joined = captured.join("\n");
    expect(joined.length).toBeGreaterThan(0);
    expect(joined).toContain("questionChars");
    expect(joined).not.toContain(questionSentinel);
    expect(joined).not.toContain(labelSentinel);
    expect(joined).not.toContain(pathSentinel);
  });
});
