import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";
import { lookupSession, touchSession } from "./graph-store";
import { GraphData } from "./types/graph";
import { callLLM } from "./index";

/**
 * MCP server, bound to one VECTRON session per SSE connection.
 *
 * Previously every MCP tool read the single global graph, so any MCP
 * client saw whichever graph had been uploaded most recently, by
 * anyone. Now a client must connect with
 *   GET /sse?vectronSession=<sessionId from /api/upload or /api/clone>
 * and every tool in that connection reads only that session's graph.
 * A missing session id is 401, an expired session is 410, an unknown
 * id is 404.
 *
 * This server is local-only: startMCPServer binds 127.0.0.1 and the
 * port must not be exposed publicly. There is no auth on the SSE
 * endpoint beyond the (unguessable, random-UUID) session id.
 */

export const mcpApp = express();

mcpApp.use(express.json());

function createVectronMcpServer(vectronSessionId: string): McpServer {
  const server = new McpServer({
    name: "vectron",
    version: "1.0.0",
  });

  const getSessionGraph = (): GraphData | null => {
    const lookup = lookupSession(vectronSessionId);
    if (lookup.status !== "active") return null;
    touchSession(vectronSessionId);
    return lookup.session.graph;
  };

  const hasSessionGraph = (): boolean => getSessionGraph() !== null;

  server.tool("vectron_status", "Check if VECTRON has a graph loaded", {}, async () => {
    if (!hasSessionGraph()) {
      return {
        content: [{ type: "text", text: "No graph loaded for this session. Upload a ZIP or clone a repo to VECTRON first." }],
      };
    }

    const graph = getSessionGraph();
    return {
      content: [
        {
          type: "text",
          text: `Graph loaded: ${graph?.nodes.length ?? 0} nodes, ${graph?.edges.length ?? 0} edges`,
        },
      ],
    };
  });

  server.tool(
    "vectron_blast_radius",
    "Find all nodes affected if a given node is changed. Returns the blast radius.",
    { nodeLabel: z.string(), depth: z.number().optional() },
    async ({ nodeLabel, depth = 3 }) => {
      const graph = getSessionGraph();
      if (!graph) {
        return { content: [{ type: "text", text: "No graph loaded for this session." }] };
      }

      const node = graph.nodes.find(
        (candidate) => candidate.label.toLowerCase() === nodeLabel.toLowerCase(),
      );
      if (!node) {
        return {
          content: [{ type: "text", text: `Node "${nodeLabel}" not found.` }],
        };
      }

      const visited = new Set<string>();
      const queue: Array<{ id: string; d: number }> = [{ id: node.id, d: 0 }];
      const affected: Array<{ label: string; type: string; depth: number }> = [];

      while (queue.length > 0) {
        const current = queue.shift();
        if (!current) continue;

        const { id, d } = current;
        if (visited.has(id) || d > depth) continue;
        visited.add(id);

        const currentNode = graph.nodes.find((candidate) => candidate.id === id);
        if (currentNode && id !== node.id) {
          affected.push({ label: currentNode.label, type: currentNode.type, depth: d });
        }

        graph.edges
          .filter((edge) => edge.source === id)
          .forEach((edge) => queue.push({ id: edge.target, d: d + 1 }));
      }

      const summary =
        affected.length === 0
          ? `No downstream dependencies found for "${nodeLabel}"`
          : `Changing "${nodeLabel}" affects ${affected.length} nodes:\n${affected
              .map((item) => `  depth ${item.depth}: ${item.label} (${item.type})`)
              .join("\n")}`;

      return { content: [{ type: "text", text: summary }] };
    },
  );

  server.tool(
    "vectron_get_callers",
    "Find all nodes that call or depend on a given node",
    { nodeLabel: z.string() },
    async ({ nodeLabel }) => {
      const graph = getSessionGraph();
      if (!graph) {
        return { content: [{ type: "text", text: "No graph loaded for this session." }] };
      }

      const node = graph.nodes.find(
        (candidate) => candidate.label.toLowerCase() === nodeLabel.toLowerCase(),
      );
      if (!node) {
        return {
          content: [{ type: "text", text: `Node "${nodeLabel}" not found.` }],
        };
      }

      const callers = graph.edges
        .filter((edge) => edge.target === node.id)
        .map((edge) => {
          const caller = graph.nodes.find((candidate) => candidate.id === edge.source);
          return caller ? `${caller.label} (${caller.type}) via ${edge.kind}` : edge.source;
        });

      const text =
        callers.length === 0
          ? `Nothing calls "${nodeLabel}"`
          : `${callers.length} callers of "${nodeLabel}":\n${callers
              .map((caller) => `  - ${caller}`)
              .join("\n")}`;

      return { content: [{ type: "text", text }] };
    },
  );

  server.tool(
    "vectron_get_dependencies",
    "Find everything a given node depends on",
    { nodeLabel: z.string() },
    async ({ nodeLabel }) => {
      const graph = getSessionGraph();
      if (!graph) {
        return { content: [{ type: "text", text: "No graph loaded for this session." }] };
      }

      const node = graph.nodes.find(
        (candidate) => candidate.label.toLowerCase() === nodeLabel.toLowerCase(),
      );
      if (!node) {
        return {
          content: [{ type: "text", text: `Node "${nodeLabel}" not found.` }],
        };
      }

      const dependencies = graph.edges
        .filter((edge) => edge.source === node.id)
        .map((edge) => {
          const dependency = graph.nodes.find((candidate) => candidate.id === edge.target);
          return dependency ? `${dependency.label} (${dependency.type}) via ${edge.kind}` : edge.target;
        });

      const text =
        dependencies.length === 0
          ? `"${nodeLabel}" has no dependencies`
          : `"${nodeLabel}" depends on ${dependencies.length} nodes:\n${dependencies
              .map((dependency) => `  - ${dependency}`)
              .join("\n")}`;

      return { content: [{ type: "text", text }] };
    },
  );

  server.tool(
    "vectron_query",
    "Ask a natural language question about the codebase",
    { question: z.string() },
    async ({ question }) => {
      const graph = getSessionGraph();
      if (!graph) {
        return { content: [{ type: "text", text: "No graph loaded for this session." }] };
      }

      const summary = graph.nodes
        .slice(0, 100)
        .map((node) => `${node.id}|${node.label}|${node.type}`)
        .join("\n");

      const systemPrompt =
        "You are an expert codebase analyst. Answer questions about this codebase graph concisely.";
      const userMessage = `Graph nodes:\n${summary}\n\nQuestion: ${question}`;

      try {
        const answer = await callLLM(systemPrompt, userMessage);
        return { content: [{ type: "text", text: answer.content }] };
      } catch {
        return { content: [{ type: "text", text: "Failed to query LLM." }] };
      }
    },
  );

  return server;
}

const transports: Record<string, SSEServerTransport> = {};

mcpApp.get("/sse", async (req, res) => {
  const vectronSessionId =
    (req.query.vectronSession as string | undefined) ||
    (req.query.vectronSessionId as string | undefined);

  if (!vectronSessionId) {
    res
      .status(401)
      .send("Missing vectronSession parameter. Connect with /sse?vectronSession=<sessionId from /api/upload or /api/clone>.");
    return;
  }

  const lookup = lookupSession(vectronSessionId);
  if (lookup.status === "expired") {
    res.status(410).send("Vectron session expired. Upload or clone the repository again.");
    return;
  }
  if (lookup.status === "missing") {
    res.status(404).send("Vectron session not found. Upload or clone the repository again.");
    return;
  }

  try {
    const server = createVectronMcpServer(vectronSessionId);
    const transport = new SSEServerTransport("/messages", res);
    const sessionId = transport.sessionId;
    transports[sessionId] = transport;

    transport.onclose = () => {
      delete transports[sessionId];
    };

    await server.connect(transport);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[VECTRON MCP] Failed to start SSE transport:", message);
    if (!res.headersSent) {
      res.status(500).send("Failed to start MCP session");
    }
  }
});

mcpApp.post("/messages", async (req, res) => {
  const sessionId = req.query.sessionId as string | undefined;
  if (!sessionId) {
    res.status(400).send("Missing sessionId parameter");
    return;
  }

  const transport = transports[sessionId];
  if (!transport) {
    res.status(404).send("Session not found");
    return;
  }

  await transport.handlePostMessage(req, res, req.body);
});

export const startMCPServer = () => {
  // Local-only: bind loopback explicitly. Do not expose port 3002
  // publicly — the SSE endpoint has no auth beyond the session id.
  mcpApp.listen(3002, "127.0.0.1", () => {
    console.log("[VECTRON MCP] Server running on http://127.0.0.1:3002/sse (local only)");
  });
};
