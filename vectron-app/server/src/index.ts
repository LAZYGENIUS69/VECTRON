import dotenv from "dotenv";
dotenv.config();

import express from "express";
import fs from "fs/promises";
import os from "os";
import path from "path";
import cors from "cors";
import multer from "multer";
import AdmZip from "adm-zip";
import Cerebras from "@cerebras/cerebras_cloud_sdk";
import Groq from "groq-sdk";
import fetch from "node-fetch";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { buildGraphWithReport, type GraphData } from "@vectron/parser-core";
import {
  createSession,
  GraphTooLargeError,
  lookupSession,
  startSessionSweeper,
  touchSession,
} from "./graph-store";
import { startMCPServer } from "./mcp-server";
import {
  fileLimiter,
  isTrustProxyOff,
  llmLimiter,
  llmTokenBudget,
  logSecurityStartupWarnings,
  publishQuota,
  recordLlmTokens,
  uploadCloneLimiter,
} from "./rate-limit";
import { turnstileGuard } from "./turnstile";
import { BlockedUrlError, createSafeFetch, validateLlmBaseUrl } from "./ssrf";
import { isSupportedSourcePath } from "@vectron/parser-core";
import {
  collectSourceFilesFromZipEntries,
  type ZipCollectOptions,
  type ZipEntryLike,
} from "./zip-safety";

const app = express();
app.disable("x-powered-by");
const trustProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? "1", 10);
app.set(
  "trust proxy",
  isTrustProxyOff() ? false : Number.isFinite(trustProxyHops) && trustProxyHops >= 1 ? trustProxyHops : 1,
);
logSecurityStartupWarnings();
const PORT = process.env.PORT || 3001;

const GITHUB_DOWNLOAD_TIMEOUT_MS = 30_000;

/** Legacy server-side ingest stays off unless explicitly enabled. */
function serverIngestEnabled(): boolean {
  return process.env.VECTRON_SERVER_INGEST === "1";
}

interface ProcessDefinition {
  name: string;
  steps: number;
  entryPoint: string;
  explanation: string;
  mermaid: string;
}

interface ReportStats {
  totalFiles: number;
  totalFunctions: number;
  mostConnectedComponent: string;
  mostConnectedDegree: number;
  deepestDependencyChain: string;
  deepestDependencyDepth: number;
}

interface AgentCardResponse {
  title: string;
  icon: string;
  content: string;
}

interface AgentAnalysisResponse {
  agents: {
    security: AgentCardResponse;
    architecture: AgentCardResponse;
    performance: AgentCardResponse;
    quality: AgentCardResponse;
    onboarding: AgentCardResponse;
  };
  generatedAt: string;
}

interface LLMProvider {
  name: string;
  isConfigured: boolean;
  call: () => Promise<string>;
}

type LLMProviderKey = "auto" | "openai" | "anthropic" | "groq" | "cerebras" | "custom";

interface LLMConfigPayload {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl?: string;
}

interface CustomLLMConfig {
  provider: Exclude<LLMProviderKey, "auto">;
  apiKey: string;
  model: string;
  baseUrl?: string;
}

interface LLMCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

interface LLMCallResult {
  content: string;
  provider: string;
}

interface LLMCallOptions {
  primaryTemperature?: number;
  primaryReasoning?: boolean;
  maxTokens?: number;
}

interface SourceFile {
  path: string;
  content: string;
}

class CloneValidationError extends Error {}
class CloneTimeoutError extends Error {}
class CloneAccessError extends Error {}
class CloneTooLargeError extends Error {}

function isSmallCodebase(graphData: GraphData): boolean {
  return graphData.nodes.length < 200;
}

function hasValidGroqApiKey(): boolean {
  const apiKey = process.env.GROQ_API_KEY || "";
  return !!apiKey && apiKey !== "PASTE_YOUR_KEY_HERE" && apiKey !== "your_actual_key_here";
}

function hasValidCerebrasApiKey(): boolean {
  const apiKey = process.env.CEREBRAS_API_KEY || "";
  return !!apiKey && apiKey !== "PASTE_YOUR_KEY_HERE" && apiKey !== "your_key_here";
}

function hasValidGlmApiKey(): boolean {
  const apiKey = process.env.GLM_API_KEY || "";
  return !!apiKey && apiKey !== "PASTE_YOUR_KEY_HERE" && apiKey !== "your_key_here";
}

function getActiveProviderOrder(): Array<"glm" | "groq" | "cerebras"> {
  const activeProvider = (process.env.ACTIVE_PROVIDER || "").trim().toLowerCase();

  if (activeProvider === "glm") {
    return ["glm", "groq", "cerebras"];
  }

  return ["groq", "cerebras"];
}

function isLLMProviderKey(value: string): value is LLMProviderKey {
  return ["auto", "openai", "anthropic", "groq", "cerebras", "custom"].includes(value);
}

function formatProviderName(provider: string): string {
  const labels: Record<string, string> = {
    auto: "Auto",
    openai: "OpenAI",
    anthropic: "Anthropic",
    groq: "Groq",
    cerebras: "Cerebras",
    custom: "Custom",
  };

  return labels[provider] ?? provider;
}

function normalizeLLMConfig(config?: Partial<LLMConfigPayload> | null): CustomLLMConfig | null {
  const providerValue = (config?.provider ?? "").trim().toLowerCase();
  if (!isLLMProviderKey(providerValue) || providerValue === "auto") {
    return null;
  }

  const apiKey = config?.apiKey?.trim() ?? "";
  if (!apiKey) {
    return null;
  }

  const defaultModels: Record<Exclude<LLMProviderKey, "auto" | "custom">, string> = {
    openai: "gpt-4o",
    anthropic: "claude-sonnet-4-5",
    groq: "openai/gpt-oss-120b",
    cerebras: "gpt-oss-120b",
  };

  const incomingModel = config?.model?.trim() ?? "";
  const model =
    providerValue === "custom"
      ? incomingModel
      : incomingModel || defaultModels[providerValue];

  if (!model) {
    return null;
  }

  return {
    provider: providerValue,
    apiKey,
    model,
    baseUrl: config?.baseUrl?.trim() || undefined,
  };
}

export async function callLLM(
  systemPrompt: string,
  userMessage: string,
  options: LLMCallOptions = {},
): Promise<LLMCallResult> {
  const glmPrompt = systemPrompt.trim()
    ? `${systemPrompt.trim()}\n\n${userMessage}`
    : userMessage;

  const providerMap: Record<"glm" | "groq" | "cerebras", LLMProvider> = {
    glm: {
      name: "GLM-5",
      isConfigured: hasValidGlmApiKey(),
      call: async () => {
        const response = await fetch("https://api.z.ai/api/paas/v4/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.GLM_API_KEY}`,
          },
          body: JSON.stringify({
            model: "glm-5",
            messages: [{ role: "user", content: glmPrompt }],
            max_tokens: options.maxTokens ?? 4000,
          }),
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`HTTP ${response.status}: ${errorText || "GLM request failed"}`);
        }

        const data = (await response.json()) as LLMCompletionResponse;
        return data.choices?.[0]?.message?.content ?? "";
      },
    },
    groq: {
      name: "Groq",
      isConfigured: hasValidGroqApiKey(),
      call: async () => {
        const groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
        const res = await groqClient.chat.completions.create({
          model: "openai/gpt-oss-120b",
          messages: [
            { role: "system" as const, content: systemPrompt },
            { role: "user" as const, content: userMessage },
          ],
          max_tokens: options.maxTokens ?? 2048,
          ...(typeof options.primaryTemperature === "number"
            ? { temperature: options.primaryTemperature }
            : { temperature: 0.3 }),
        });
        return (res as LLMCompletionResponse).choices?.[0]?.message?.content ?? "";
      },
    },
    cerebras: {
      name: "Cerebras",
      isConfigured: hasValidCerebrasApiKey(),
      call: async () => {
        const cerebrasClient = new Cerebras({ apiKey: process.env.CEREBRAS_API_KEY });
        const res = await cerebrasClient.chat.completions.create({
          model: "gpt-oss-120b",
          messages: [
            { role: "system" as const, content: systemPrompt },
            { role: "user" as const, content: userMessage },
          ],
          max_tokens: options.maxTokens ?? 2048,
        });
        return (res as LLMCompletionResponse).choices?.[0]?.message?.content ?? "";
      },
    },
  };

  const providers = getActiveProviderOrder().map((providerKey) => providerMap[providerKey]);
  const failures: string[] = [];

  for (const provider of providers) {
    if (!provider.isConfigured) {
      continue;
    }

    try {
      console.log(`[LLM] Trying ${provider.name}...`);
      const result = (await provider.call()).trim();

      if (!result) {
        console.warn(`[LLM] ${provider.name} returned an empty response`);
        failures.push(`${provider.name}: empty response`);
        continue;
      }

      console.log(`[LLM] Success with ${provider.name}`);
      return {
        content: result,
        provider: provider.name,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      failures.push(`${provider.name}: ${err instanceof Error ? err.name : "Error"}`);
      console.warn(`[LLM] ${provider.name} failed (${err instanceof Error ? err.name : "Error"})`);
      continue;
    }
  }

  if (failures.length === 0) {
    throw new Error("All LLM providers are unavailable");
  }

  throw new Error(`All LLM providers failed: ${failures.join(" | ")}`);
}

async function callLLMWithConfig(
  systemPrompt: string,
  userMessage: string,
  config: CustomLLMConfig,
  options: LLMCallOptions = {},
): Promise<LLMCallResult> {
  // BYOK base URLs are kept, but only for allowlisted provider hosts that
  // resolve to public IPs. The connection is pinned to the validated IP and
  // redirects are re-checked on every hop (see ssrf.ts).
  const baseUrl = validateLlmBaseUrl(config.provider, config.baseUrl);
  const safeFetchForProvider = createSafeFetch(config.provider);

  if (config.provider === "openai" || config.provider === "custom") {
    const client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: baseUrl.toString().replace(/\/$/, ""),
      fetch: safeFetchForProvider,
    });
    const res = await client.chat.completions.create({
      model: config.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      max_tokens: options.maxTokens ?? 1024,
    });
    return {
      content: res.choices[0]?.message?.content ?? "",
      provider: formatProviderName(config.provider),
    };
  }

  if (config.provider === "anthropic") {
    const client = new Anthropic({ apiKey: config.apiKey, fetch: safeFetchForProvider });
    const res = await client.messages.create({
      model: config.model,
      max_tokens: 1024,
      ...(typeof options.maxTokens === "number" ? { max_tokens: options.maxTokens } : {}),
      messages: [{ role: "user", content: userMessage }],
      system: systemPrompt,
    });
    return {
      content: (res.content[0] as { text?: string } | undefined)?.text ?? "",
      provider: "Anthropic",
    };
  }

  if (config.provider === "groq") {
    const client = new Groq({ apiKey: config.apiKey, fetch: safeFetchForProvider });
    const res = await client.chat.completions.create({
      model: config.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      max_tokens: options.maxTokens ?? 1024,
    });
    return {
      content: (res as LLMCompletionResponse).choices?.[0]?.message?.content ?? "",
      provider: "Groq",
    };
  }

  if (config.provider === "cerebras") {
    const client = new Cerebras({ apiKey: config.apiKey, fetch: safeFetchForProvider });
    const res = await client.chat.completions.create({
      model: config.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      max_tokens: options.maxTokens ?? 1024,
    });
    return {
      content: (res as LLMCompletionResponse).choices?.[0]?.message?.content ?? "",
      provider: "Cerebras",
    };
  }

  throw new Error(`Unknown provider: ${config.provider}`);
}

async function callAgentWithFallback(systemPrompt: string, userMessage: string): Promise<string> {
  const fallback = await callLLM(systemPrompt, userMessage, {
    primaryTemperature: 0.2,
    maxTokens: 1024,
  });
  return fallback.content;
}

function buildCompactGraphSummary(graphData: GraphData): string {
  const nodeDegree = new Map<string, number>();
  graphData.edges.forEach((edge) => {
    nodeDegree.set(edge.source, (nodeDegree.get(edge.source) || 0) + 1);
    nodeDegree.set(edge.target, (nodeDegree.get(edge.target) || 0) + 1);
  });

  const isLarge = graphData.nodes.length > 100;
  const filteredNodes = isLarge
    ? graphData.nodes.filter(
        (node) =>
          node.type === "file" ||
          node.type === "doc" ||
          node.type === "class" ||
          (nodeDegree.get(node.id) || 0) > 2,
      )
    : graphData.nodes;

  const filteredNodeIds = new Set(filteredNodes.map((node) => node.id));
  const filteredEdges = graphData.edges.filter(
    (edge) => filteredNodeIds.has(edge.source) && filteredNodeIds.has(edge.target),
  );

  const idToLabel = new Map<string, string>();
  graphData.nodes.forEach((node) => {
    idToLabel.set(node.id, node.label || node.id);
  });

  const nodeSummaries = filteredNodes.map(
    (node) =>
      `id: ${node.id} | label: ${node.label} | type: ${node.type} | file: ${node.filePath}`,
  );
  const edgeSummaries = filteredEdges.map((edge) => {
    const sourceLabel = idToLabel.get(edge.source) || edge.source;
    const targetLabel = idToLabel.get(edge.target) || edge.target;
    return `${sourceLabel} --${edge.kind}--> ${targetLabel}`;
  });

  let summary = "NODES:\n";
  summary += nodeSummaries.length > 0 ? nodeSummaries.join("\n") : "None";
  summary += "\n\nEDGES:\n";
  summary += edgeSummaries.length > 0 ? edgeSummaries.join("\n") : "None";

  if (summary.length > 12000) {
    summary = summary.substring(0, 12000) + "... [truncated]";
  }

  return summary;
}

function extractMermaidLabels(mermaid: string): string[] {
  const matches = mermaid.match(/\[[^\]]+\]/g) || [];
  return matches.map((match) => match.slice(1, -1).trim()).filter(Boolean);
}

function sanitizeProcesses(
  raw: unknown,
  allowedLabels: Set<string>,
  minimumSteps: number,
  focusNode?: string,
): ProcessDefinition[] {
  if (!Array.isArray(raw)) return [];

  return raw
    .map((item) => {
      if (!item || typeof item !== "object") return null;

      const candidate = item as Partial<ProcessDefinition>;
      const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
      const entryPoint =
        typeof candidate.entryPoint === "string" ? candidate.entryPoint.trim() : "";
      const explanation =
        typeof candidate.explanation === "string" ? candidate.explanation.trim() : "";
      const mermaid = typeof candidate.mermaid === "string" ? candidate.mermaid.trim() : "";
      const steps =
        typeof candidate.steps === "number" && Number.isFinite(candidate.steps)
          ? Math.max(0, Math.floor(candidate.steps))
          : 0;

      const labels = extractMermaidLabels(mermaid);
      const hasOnlyKnownLabels =
        labels.length >= minimumSteps && labels.every((label) => allowedLabels.has(label));
      const hasFocusNode = !focusNode || labels.includes(focusNode);

      if (
        !name ||
        !explanation ||
        !mermaid ||
        steps < minimumSteps ||
        !hasOnlyKnownLabels ||
        !hasFocusNode
      ) {
        return null;
      }

      return {
        name,
        steps,
        entryPoint: entryPoint || labels[0] || name,
        explanation,
        mermaid,
      };
    })
    .filter((process): process is ProcessDefinition => process !== null);
}

const PROCESS_EDGE_KINDS = new Set(["CALLS", "IMPORTS", "DEFINES"]);
const PROCESS_KEYWORDS = [
  "app",
  "main",
  "index",
  "start",
  "init",
  "load",
  "fetch",
  "query",
  "route",
  "api",
  "render",
  "view",
  "page",
  "screen",
  "upload",
  "create",
  "update",
  "handle",
  "submit",
];

function sanitizeMermaidLabel(label: string): string {
  return label.replace(/[[\]"]/g, "").trim() || "Unknown";
}

function detectHeuristicProcesses(
  graphData: GraphData,
  minimumSteps: number,
  focusNode?: string,
): ProcessDefinition[] {
  const nodeById = new Map(graphData.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();

  graphData.nodes.forEach((node) => {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  });

  graphData.edges.forEach((edge) => {
    if (!PROCESS_EDGE_KINDS.has(edge.kind)) return;
    outgoing.get(edge.source)?.push(edge.target);
    incoming.get(edge.target)?.push(edge.source);
  });

  const scoreNode = (nodeId: string): number => {
    const node = nodeById.get(nodeId);
    if (!node) return 0;
    const label = node.label.toLowerCase();
    const keywordScore = PROCESS_KEYWORDS.reduce(
      (sum, keyword) => sum + (label.includes(keyword) ? 6 : 0),
      0,
    );
    const typeScore = node.type === "file" ? 8 : node.type === "function" || node.type === "method" ? 5 : 3;
    return (
      keywordScore +
      typeScore +
      (outgoing.get(nodeId)?.length ?? 0) * 3 +
      (incoming.get(nodeId)?.length ?? 0)
    );
  };

  const extendForward = (startId: string, maxSteps = 5): string[] => {
    const visited = new Set<string>([startId]);
    const path = [startId];
    let currentId = startId;

    while (path.length < maxSteps) {
      const nextCandidates = (outgoing.get(currentId) ?? [])
        .filter((candidateId) => !visited.has(candidateId))
        .sort((a, b) => scoreNode(b) - scoreNode(a));

      const nextId = nextCandidates[0];
      if (!nextId) break;

      path.push(nextId);
      visited.add(nextId);
      currentId = nextId;
    }

    return path;
  };

  const buildFocusedPath = (focusId: string, maxSteps = 5): string[] => {
    const prefixCandidates = (incoming.get(focusId) ?? []).sort((a, b) => scoreNode(b) - scoreNode(a));
    const prefix = prefixCandidates[0] ? [prefixCandidates[0]] : [];
    const suffix = extendForward(focusId, maxSteps - prefix.length);
    const combined = [...prefix, ...suffix];
    return Array.from(new Set(combined)).slice(0, maxSteps);
  };

  const candidateIds = focusNode
    ? graphData.nodes
        .filter((node) => node.label === focusNode)
        .map((node) => node.id)
    : graphData.nodes
        .filter((node) =>
          ["file", "function", "method", "class", "python_function", "python_class"].includes(node.type),
        )
        .sort((a, b) => scoreNode(b.id) - scoreNode(a.id))
        .slice(0, 12)
        .map((node) => node.id);

  const processes: ProcessDefinition[] = [];
  const seenSignatures = new Set<string>();

  for (const candidateId of candidateIds) {
    const pathIds = focusNode ? buildFocusedPath(candidateId) : extendForward(candidateId);
    if (pathIds.length < minimumSteps) continue;

    const pathNodes = pathIds
      .map((nodeId) => nodeById.get(nodeId))
      .filter((node): node is NonNullable<typeof node> => !!node);

    if (pathNodes.length < minimumSteps) continue;
    if (focusNode && !pathNodes.some((node) => node.label === focusNode)) continue;

    const signature = pathNodes.map((node) => node.label).join(">");
    if (seenSignatures.has(signature)) continue;
    seenSignatures.add(signature);

    const startNode = pathNodes[0];
    const mermaidLines = ["graph TD"];
    pathNodes.forEach((node, index) => {
      mermaidLines.push(`  N${index}[${sanitizeMermaidLabel(node.label)}]`);
      if (index > 0) {
        mermaidLines.push(`  N${index - 1} --> N${index}`);
      }
    });

    processes.push({
      name: `${sanitizeMermaidLabel(startNode.label)} Flow`,
      steps: pathNodes.length,
      entryPoint: startNode.label,
      explanation: `Heuristic flow beginning at ${startNode.label} and following the strongest reachable dependencies in the current graph.`,
      mermaid: mermaidLines.join("\n"),
    });

    if (processes.length >= 6) break;
  }

  return processes;
}

function computeReportStats(graphData: GraphData): ReportStats {
  const fileNodes = graphData.nodes.filter((node) => node.type === "file" || node.type === "doc");
  const functionNodes = graphData.nodes.filter(
    (node) =>
      node.type === "function" ||
      node.type === "method" ||
      node.type === "python_function" ||
      node.type === "python_class",
  );

  const degreeMap = new Map<string, number>();
  graphData.nodes.forEach((node) => degreeMap.set(node.id, 0));
  graphData.edges.forEach((edge) => {
    degreeMap.set(edge.source, (degreeMap.get(edge.source) ?? 0) + 1);
    degreeMap.set(edge.target, (degreeMap.get(edge.target) ?? 0) + 1);
  });

  let mostConnectedNode = graphData.nodes[0];
  let mostConnectedDegree = mostConnectedNode ? degreeMap.get(mostConnectedNode.id) ?? 0 : 0;
  graphData.nodes.forEach((node) => {
    const degree = degreeMap.get(node.id) ?? 0;
    if (!mostConnectedNode || degree > mostConnectedDegree) {
      mostConnectedNode = node;
      mostConnectedDegree = degree;
    }
  });

  const adjacency = new Map<string, string[]>();
  graphData.nodes.forEach((node) => adjacency.set(node.id, []));
  graphData.edges.forEach((edge) => {
    if (edge.kind === "CALLS" || edge.kind === "IMPORTS" || edge.kind === "DEFINES") {
      adjacency.get(edge.source)?.push(edge.target);
    }
  });

  let deepestStart: string | null = null;
  let deepestEnd: string | null = null;
  let deepestDepth = 0;

  graphData.nodes.forEach((startNode) => {
    const visited = new Set<string>([startNode.id]);
    const queue: Array<{ id: string; depth: number }> = [{ id: startNode.id, depth: 0 }];

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;

      if (current.depth > deepestDepth) {
        deepestDepth = current.depth;
        deepestStart = startNode.label;
        deepestEnd = graphData.nodes.find((node) => node.id === current.id)?.label ?? current.id;
      }

      const neighbors = adjacency.get(current.id) ?? [];
      neighbors.forEach((neighbor) => {
        if (visited.has(neighbor)) return;
        visited.add(neighbor);
        queue.push({ id: neighbor, depth: current.depth + 1 });
      });
    }
  });

  return {
    totalFiles: fileNodes.length,
    totalFunctions: functionNodes.length,
    mostConnectedComponent: mostConnectedNode?.label ?? "None",
    mostConnectedDegree,
    deepestDependencyChain:
      deepestStart && deepestEnd
        ? `${deepestStart} -> ${deepestEnd}`
        : "No dependency chain detected",
    deepestDependencyDepth: deepestDepth,
  };
}

// ---------------------------------------------------------------------------
// Session resolution
// ---------------------------------------------------------------------------

/** Session id supplied by the client: header first, then body, then query. */
function getSessionIdFromRequest(req: express.Request): string | undefined {
  const header = req.header("x-vectron-session");
  if (typeof header === "string" && header.trim()) return header.trim();

  const body = req.body as { sessionId?: unknown } | undefined;
  if (body && typeof body.sessionId === "string" && body.sessionId.trim()) {
    return body.sessionId.trim();
  }

  const query = req.query.sessionId;
  if (typeof query === "string" && query.trim()) return query.trim();

  return undefined;
}

type ResolvedGraph =
  | { graph: GraphData; sessionId?: string }
  | { error: "expired" | "missing" | "none" };

/**
 * Resolve the graph for a request.
 *
 * 1. A session id wins: it must resolve to that session's graph, and an
 *    expired session is a 410, an unknown id a 404. It must never fall
 *    back to another user's graph (or to the old global graph).
 * 2. Otherwise a client-supplied graphData body is accepted, for the
 *    local-parse path where the browser holds the graph.
 * 3. Otherwise there is no graph at all.
 */
function resolveGraphData(req: express.Request, fallbackGraph?: GraphData | null): ResolvedGraph {
  const sessionId = getSessionIdFromRequest(req);
  if (sessionId) {
    const lookup = lookupSession(sessionId);
    if (lookup.status === "active") {
      touchSession(sessionId);
      return { graph: lookup.session.graph, sessionId };
    }
    return { error: lookup.status };
  }

  if (fallbackGraph && Array.isArray(fallbackGraph.nodes)) {
    return { graph: fallbackGraph };
  }

  return { error: "none" };
}

function sendGraphResolutionError(
  res: express.Response,
  error: "expired" | "missing" | "none",
): void {
  if (error === "expired") {
    res.status(410).json({ error: "Session expired. Upload or clone the repository again." });
    return;
  }
  if (error === "missing") {
    res.status(404).json({ error: "Session not found. Upload or clone the repository again." });
    return;
  }
  res.status(400).json({ error: "No graph loaded" });
}

// ---------------------------------------------------------------------------
// CORS, limits and heavy-route guards
// ---------------------------------------------------------------------------
// CORS is an explicit allowlist: localhost dev + the production origin +
// any CORS_ORIGIN entries. No wildcard and no *.vercel.app regex.
const defaultCorsOrigins = ["http://localhost:5173", "https://vectron-app.vercel.app"];
const configuredCorsOrigins = (process.env.CORS_ORIGIN ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0 && origin !== "*");
const allowedOrigins = new Set([...defaultCorsOrigins, ...configuredCorsOrigins]);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }

      // No Access-Control-Allow-Origin header for unknown origins.
      callback(null, false);
    },
  }),
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));

const PUBLISH_ROUTES = ["/api/upload", "/api/clone"];
const LLM_ROUTES = [
  "/api/query",
  "/api/node-summary",
  "/api/processes",
  "/api/report",
  "/api/agent-analysis",
];

for (const route of PUBLISH_ROUTES) {
  // In-memory burst limit -> Turnstile (when enabled) -> daily publish quota.
  app.use(route, uploadCloneLimiter, turnstileGuard, publishQuota);
}
for (const route of LLM_ROUTES) {
  // In-memory burst limit -> Turnstile (when enabled) -> daily token budget.
  app.use(route, llmLimiter, turnstileGuard, llmTokenBudget);
}
app.use("/api/file", fileLimiter);

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// Streaming GitHub ZIP proxy for local dev (Vercel uses api/gh-zip.ts).
const GITHUB_ZIP_MAX_BYTES = 150 * 1024 * 1024;
const GITHUB_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

function isValidGithubName(value: string): boolean {
  return GITHUB_NAME_PATTERN.test(value) && value !== "." && value !== "..";
}

app.get("/api/gh-zip", async (req, res) => {
  const owner = String(req.query.owner ?? "").trim();
  const repo = String(req.query.repo ?? "").trim();
  if (!isValidGithubName(owner) || !isValidGithubName(repo)) {
    res.status(400).json({ error: "Enter a public GitHub repository URL, like https://github.com/facebook/react." });
    return;
  }

  try {
    const upstream = await fetch(`https://github.com/${owner}/${repo}/archive/HEAD.zip`, {
      headers: { "User-Agent": "VECTRON", Accept: "application/zip" },
      redirect: "follow",
      timeout: 60_000,
    });

    if (!upstream.ok || !upstream.body) {
      if (upstream.status === 404 || upstream.status === 403 || upstream.status === 401) {
        res.status(404).json({ error: "Repository not found. Check that it exists and is public." });
        return;
      }
      res.status(502).json({ error: "GitHub could not return this repository. Try again." });
      return;
    }

    const body = upstream.body as unknown as import("stream").Readable;

    const contentType = upstream.headers.get("content-type") ?? "";
    if (!contentType.includes("zip")) {
      body.destroy();
      res.status(502).json({ error: "GitHub did not return a ZIP archive for this repository." });
      return;
    }

    const declaredLength = Number(upstream.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > GITHUB_ZIP_MAX_BYTES) {
      body.destroy();
      res.status(413).json({ error: "Repository archive is too large (limit 150 MB)." });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    let total = 0;
    body.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > GITHUB_ZIP_MAX_BYTES) {
        body.destroy();
        res.destroy();
      }
    });
    body.on("error", () => res.destroy());
    res.on("close", () => body.destroy());
    body.pipe(res);
  } catch {
    if (!res.headersSent) {
      res.status(502).json({ error: "Could not reach GitHub. Try again." });
    } else {
      res.destroy();
    }
  }
});

app.post("/api/query", async (req, res) => {
  const { question, graphData: requestGraphData, context, llmConfig } = req.body as {
    question: string;
    graphData?: GraphData;
    context?: string;
    llmConfig?: LLMConfigPayload;
  };

  if (!question) {
    res.status(400).json({ error: "Missing question" });
    return;
  }

  // Never log request content: length only.
  console.log(`[API] Query received (questionChars=${String(question).length})`);

  let summary: string;
  if (typeof context === "string" && context.trim()) {
    summary = context;
  } else {
    const resolved = resolveGraphData(req, requestGraphData);
    if ("error" in resolved) {
      sendGraphResolutionError(res, resolved.error);
      return;
    }
    summary = buildCompactGraphSummary(resolved.graph);
  }

  try {
    // summary already set

    const systemPrompt = `You are an expert software architect analyzing a real codebase.
You have been given the actual nodes and edges of a dependency graph.

When answering questions, you MUST follow this exact format:

CALL CHAIN (always first):
ComponentA.tsx -> functionB() -> api.ts -> /endpoint -> parser.ts -> output

EXPLANATION (2-3 sentences after the chain):
Explain WHY each step happens, what data is passed between them,
and what the key logic is at each step. Be specific about function
names and file names. Write like a senior engineer explaining to
a colleague, not like documentation.

RULES:
- Only reference files and functions that exist in the provided node list
- Never say 'it appears' or 'seems to' - be direct and confident
- Always show the arrow chain first before any explanation
- If multiple call chains exist show all of them
- Be technical and specific, not generic

You MUST respond with ONLY valid JSON, no markdown, no backticks:
{
  "explanation": "CALL CHAIN:\\nA -> B -> C\\n\\nEXPLANATION:\\nyour text here",
  "relevantNodes": ["nodeId1", "nodeId2", "nodeId3"]
}`;

    const userMessage = `GRAPH DATA:\n${summary}\n\nUSER QUESTION:\n${question}`;
    const customConfig = normalizeLLMConfig(llmConfig);

    let text: string;
    let provider = "Unknown";
    if (customConfig) {
      try {
        const result = await callLLMWithConfig(systemPrompt, userMessage, customConfig);
        text = result.content;
        provider = result.provider;
      } catch (err: unknown) {
        if (err instanceof BlockedUrlError) {
          res.status(400).json({
            error: err.message,
            explanation: err.message,
            relevantNodes: [],
            provider: formatProviderName(customConfig.provider),
          });
          return;
        }
        console.warn("[LLM] Custom provider call failed (%s)", err instanceof Error ? err.name : "Error");
        res.json({
          explanation: `Your ${formatProviderName(customConfig.provider)} key returned an error. Check the key, model, and base URL.`,
          relevantNodes: [],
          provider: formatProviderName(customConfig.provider),
        });
        return;
      }
    } else {
      const result = await callLLM(systemPrompt, userMessage);
      text = result.content;
      provider = result.provider;
    }

    await recordLlmTokens(req, systemPrompt.length + userMessage.length, text.length);

    try {
      const jsonStr = text.replace(/```json\n?|```/g, "").trim();
      const parsed = JSON.parse(jsonStr);
      res.json({
        explanation: parsed.explanation || "No explanation provided.",
        relevantNodes: parsed.relevantNodes || [],
        provider,
      });
    } catch (parseErr) {
      console.error(
        "[VECTRON] AI parse error (error=%s, responseChars=%d)",
        parseErr instanceof Error ? parseErr.name : "Error",
        text.length,
      );
      res.json({
        explanation: "Could not analyze codebase response. Please try again.",
        relevantNodes: [],
        provider,
      });
    }
  } catch (err: unknown) {
    console.error("[LLM] Query error (%s)", err instanceof Error ? err.name : "Error");
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ explanation: `Query failed: ${message}`, relevantNodes: [], provider: "Unknown" });
  }
});

app.post("/api/node-summary", async (req, res) => {
  const { graphData: requestGraphData, nodeId, label, type, context } = req.body as {
    graphData?: GraphData;
    nodeId?: string;
    label?: string;
    type?: string;
    context?: string;
  };

  const hasContext = typeof context === "string" && context.trim().length > 0;
  let node: GraphData["nodes"][number] | undefined;
  let incoming: string[] = [];
  let outgoing: string[] = [];
  let resolvedLabel = label || "unknown";
  let resolvedType = type || "unknown";
  let filePath = "";

  if (!hasContext) {
    const resolved = resolveGraphData(req, requestGraphData);
    if ("error" in resolved) {
      sendGraphResolutionError(res, resolved.error);
      return;
    }
    const graphData = resolved.graph;
    if (!nodeId || !label || !type) {
      res.status(400).json({ error: "Missing graphData, nodeId, label, or type", summary: "" });
      return;
    }
    node = graphData.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) {
      res.status(404).json({ error: "Node not found in graphData", summary: "" });
      return;
    }
    incoming = graphData.edges
      .filter((edge) => edge.target === nodeId)
      .map((edge) => graphData.nodes.find((candidate) => candidate.id === edge.source)?.label ?? edge.source);
    outgoing = graphData.edges
      .filter((edge) => edge.source === nodeId)
      .map((edge) => graphData.nodes.find((candidate) => candidate.id === edge.target)?.label ?? edge.target);
    filePath = node.filePath;
  }

  if (!hasContext && (!nodeId || !label || !type)) {
    res.status(400).json({ error: "Missing context or nodeId/label/type", summary: "" });
    return;
  }

  try {
    const systemPrompt = `Given this node '${resolvedLabel}' of type '${resolvedType}' in a codebase, write exactly one sentence describing what it likely does based on its name and connections.`;
    const userMessage = hasContext
      ? context as string
      : `NODE LABEL: ${resolvedLabel}
NODE TYPE: ${resolvedType}
FILE PATH: ${filePath}
INCOMING CONNECTIONS (${incoming.length}): ${incoming.length > 0 ? incoming.join(", ") : "None"}
OUTGOING CONNECTIONS (${outgoing.length}): ${outgoing.length > 0 ? outgoing.join(", ") : "None"}

Return exactly one sentence with no markdown and no bullets.`;
    const summary = await callLLM(systemPrompt, userMessage);
    await recordLlmTokens(req, systemPrompt.length + userMessage.length, summary.content.length);
    const normalized = summary.content.replace(/\s+/g, " ").trim();
    const sentence = normalized.split(/(?<=[.!?])\s+/)[0] ?? normalized;

    res.json({ summary: sentence.trim() });
  } catch (err: unknown) {
    console.error("[LLM] Node summary error (%s)", err instanceof Error ? err.name : "Error");
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ error: `Node summary failed: ${message}`, summary: "" });
  }
});

app.post("/api/processes", async (req, res) => {
  const { graphData: requestGraphData, focusNode } = req.body as { graphData?: GraphData; focusNode?: string };
  const resolved = resolveGraphData(req, requestGraphData);
  const minimumSteps = 3;

  if ("error" in resolved) {
    sendGraphResolutionError(res, resolved.error);
    return;
  }
  const graphData = resolved.graph;

  try {
    const summary = buildCompactGraphSummary(graphData);
    const allowedLabels = new Set(graphData.nodes.map((node) => node.label));
    const systemPrompt = `You are an expert software architect with deep reasoning capabilities.
You have been given a complete dependency graph of a real codebase.

Your task is to detect ALL meaningful processes in this codebase.
A process is a complete execution flow from a trigger point 
(user action, API call, event handler, entry point) through 
every function call, all the way to a final output or side effect.

Think step by step:

STEP 1 - Find all entry points:
Look for nodes that have zero or few incoming edges but many 
outgoing edges. These are likely entry points:
- Event handlers (onClick, onSubmit, handleX)
- API endpoints (/api/*)
- Main functions
- React component mount effects

STEP 2 - Trace each entry point:
For each entry point, follow the outgoing edges through the graph.
Map the complete execution chain until you reach leaf nodes.

STEP 3 - Name each process:
Give each process a human readable name describing what it does
from a user perspective. Example: 'File Upload Flow' not 'handleUpload chain'

STEP 4 - Generate Mermaid diagram:
For each process create a valid Mermaid flowchart showing
every step in the execution chain.

RETURN strictly valid JSON only:
{
  'processes': [
    {
      'name': 'human readable process name',
      'steps': number of nodes in the chain,
      'entryPoint': 'the starting node label',
      'explanation': 'plain english description of what this process does and why it matters',
      'mermaid': 'graph TD\n  A[entryPoint] --> B[step2]\n  B --> C[step3]...'
    }
  ]
}

${focusNode ? `Focus specifically on processes that involve the node '${focusNode}'.
Only return processes where this node appears as a step.` : ""}

Rules:
- Detect minimum 5 processes, maximum 15
- Each process must have at least ${minimumSteps} steps
- Only use node labels that actually exist in the provided graph
- Never return empty processes array
- Mermaid syntax must be valid graph TD format`;

    const processesUserMessage = `GRAPH DATA:\n${summary}`;
    const text = await callLLM(systemPrompt, processesUserMessage, {
      maxTokens: 4096,
    });
    await recordLlmTokens(req, systemPrompt.length + processesUserMessage.length, text.content.length);

    try {
      const jsonStr = text.content.replace(/```json\n?|```/g, "").trim();
      const parsed = JSON.parse(jsonStr);
      const processes = sanitizeProcesses(
        parsed.processes,
        allowedLabels,
        minimumSteps,
        focusNode,
      );
      const finalProcesses =
        processes.length > 0 ? processes : detectHeuristicProcesses(graphData, minimumSteps, focusNode);
      console.log("Processes detected:", finalProcesses.length);
      res.json({ processes: finalProcesses });
    } catch (parseErr) {
      console.error(
        "[VECTRON] Process parse error (error=%s, responseChars=%d)",
        parseErr instanceof Error ? parseErr.name : "Error",
        text.content.length,
      );
      const fallbackProcesses = detectHeuristicProcesses(graphData, minimumSteps, focusNode);
      res.json({ processes: fallbackProcesses });
    }
  } catch (err: unknown) {
    console.error("[LLM] Process detection error (%s)", err instanceof Error ? err.name : "Error");
    try {
      const fallbackProcesses = detectHeuristicProcesses(graphData, minimumSteps, focusNode);
      if (fallbackProcesses.length > 0) {
        res.json({ processes: fallbackProcesses });
        return;
      }
    } catch (fallbackErr) {
      console.error("[VECTRON] Heuristic process fallback failed (%s)", fallbackErr instanceof Error ? fallbackErr.name : "Error");
    }
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ error: `Process detection failed: ${message}`, processes: [] });
  }
});

app.post("/api/report", async (req, res) => {
  const { graphData: requestGraphData, context } = req.body as { graphData?: GraphData; context?: string };

  let summary: string;
  let stats: ReportStats;
  if (typeof context === "string" && context.trim()) {
    summary = context;
    stats = {
      totalFiles: 0,
      totalFunctions: 0,
      mostConnectedComponent: "n/a",
      mostConnectedDegree: 0,
      deepestDependencyChain: "n/a",
      deepestDependencyDepth: 0,
    };
  } else {
    const resolved = resolveGraphData(req, requestGraphData);
    if ("error" in resolved) {
      sendGraphResolutionError(res, resolved.error);
      return;
    }
    const graphData = resolved.graph;
    summary = buildCompactGraphSummary(graphData);
    stats = computeReportStats(graphData);
  }

  try {
    const systemPrompt = `You are a senior software architect. Analyze this codebase knowledge graph and generate a comprehensive intelligence report.
Use extended reasoning to deeply analyze this codebase.
Think step by step before writing each section.

Respond in clean markdown format with these exact sections:

# Codebase Intelligence Report

## Executive Summary
2-3 sentences describing what this project does and its overall architecture.

## Architecture Overview
Describe the main architectural pattern, key layers, and how they interact.
Reference specific files and their roles.

## Component Breakdown
For each major file/component: what it does, what it depends on,
what depends on it.

## Dependency Hotspots
Top 5 most connected nodes - these are the riskiest to change.
Format as: **filename** - N connections - why it matters

## Risk Assessment
Which parts of the codebase are most fragile? What would cause
the most damage if changed? Be specific with file names.

## Onboarding Guide
If a new developer joined today, what 5 files should they read first
and in what order? Why?

## Quick Stats
- Total files parsed
- Total functions detected
- Most connected component
- Deepest dependency chain

Only reference nodes that actually exist in the provided graph.
Be specific, technical, and useful. Write like a senior engineer.`;

    const reportUserMessage = `GRAPH DATA:\n${summary}\n\nEXACT STATS:\n- Total files parsed: ${stats.totalFiles}\n- Total functions detected: ${stats.totalFunctions}\n- Most connected component: ${stats.mostConnectedComponent} (${stats.mostConnectedDegree} connections)\n- Deepest dependency chain: ${stats.deepestDependencyChain} (${stats.deepestDependencyDepth} hops)`;
    const text = await callLLM(systemPrompt, reportUserMessage, {
      primaryTemperature: 0.2,
    });
    await recordLlmTokens(req, systemPrompt.length + reportUserMessage.length, text.content.length);

    res.json({ report: text.content.trim() });
  } catch (err: unknown) {
    console.error("Report generation error (%s)", err instanceof Error ? err.name : "Error");
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ error: `Report generation failed: ${message}`, report: "" });
  }
});

app.post("/api/agent-analysis", async (req, res) => {
  const { graphData: requestGraphData, context } = req.body as { graphData?: GraphData; context?: string };

  let graphSummary: string;
  if (typeof context === "string" && context.trim()) {
    graphSummary = `GRAPH DATA:\n${context}`;
  } else {
    const resolved = resolveGraphData(req, requestGraphData);
    if ("error" in resolved) {
      sendGraphResolutionError(res, resolved.error);
      return;
    }
    graphSummary = `GRAPH DATA:\n${buildCompactGraphSummary(resolved.graph)}`;
  }

  try {

    const securityPrompt = `You are a senior security engineer analyzing a codebase knowledge graph. Identify security concerns including:
- Exposed API endpoints with no apparent auth
- Functions that handle user input (potential injection points)
- Authentication and authorization patterns
- Dependency on external services (attack surface)
- Hardcoded values or config exposure risks

Be specific. Reference actual node names from the graph.
Format your response as:
RISK LEVEL: HIGH/MEDIUM/LOW
FINDINGS:
1. [finding with specific node name]
2. [finding with specific node name]
RECOMMENDATIONS:
1. [specific actionable recommendation]`;

    const architecturePrompt = `You are a senior software architect analyzing a codebase knowledge graph. Analyze the architectural quality including:
- Circular dependencies between modules
- Coupling and cohesion between components
- Separation of concerns violations
- God objects or files with too many responsibilities
- Module boundary violations

Be specific. Reference actual node names from the graph.
Format your response as:
ARCHITECTURE SCORE: X/10
FINDINGS:
1. [finding with specific node name]
RECOMMENDATIONS:
1. [specific actionable recommendation]`;

    const performancePrompt = `You are a performance engineering expert analyzing a codebase knowledge graph. Identify performance concerns including:
- Hot paths (most called functions based on edge count)
- Potential bottlenecks (high in-degree nodes)
- Functions called in loops or render cycles
- Heavy dependency chains that add latency

Be specific. Reference actual node names from the graph.
Format your response as:
PERFORMANCE SCORE: X/10
HOT PATHS:
1. [node name] - called by N nodes
BOTTLENECKS:
1. [specific concern]
RECOMMENDATIONS:
1. [specific actionable recommendation]`;

    const qualityPrompt = `You are a code quality expert analyzing a codebase knowledge graph. Assess code quality including:
- Dead code (nodes with zero incoming edges)
- Overly connected functions (god functions)
- Naming convention consistency
- Test coverage gaps (functions with no test-related callers)
- Code duplication patterns

Be specific. Reference actual node names from the graph.
Format your response as:
QUALITY SCORE: X/10
ISSUES FOUND:
1. [issue with specific node name]
DEAD CODE CANDIDATES:
1. [node name]
RECOMMENDATIONS:
1. [specific actionable recommendation]`;

    const onboardingPrompt = `You are a senior developer creating an onboarding guide for a new developer joining this codebase. Based on the knowledge graph:
- Identify the 5 most important files to read first
- Explain the core data flow in plain English
- Identify the main entry points
- Explain what each major module does
- Suggest a learning path

Be specific. Reference actual node names from the graph.
Format your response as:
START HERE:
1. [file name] - [why]
CORE DATA FLOW:
[plain english explanation]
LEARNING PATH:
1. [step]`;

    const [security, architecture, performance, quality, onboarding] =
      await Promise.all([
        callAgentWithFallback(securityPrompt, graphSummary),
        callAgentWithFallback(architecturePrompt, graphSummary),
        callAgentWithFallback(performancePrompt, graphSummary),
        callAgentWithFallback(qualityPrompt, graphSummary),
        callAgentWithFallback(onboardingPrompt, graphSummary),
      ]);
    const agentInputChars =
      (securityPrompt.length +
        architecturePrompt.length +
        performancePrompt.length +
        qualityPrompt.length +
        onboardingPrompt.length) +
      graphSummary.length * 5;
    const agentOutputChars =
      security.length + architecture.length + performance.length + quality.length + onboarding.length;
    await recordLlmTokens(req, agentInputChars, agentOutputChars);

    const payload: AgentAnalysisResponse = {
      agents: {
        security: { title: "Security Analysis", icon: "🔴", content: security },
        architecture: { title: "Architecture Review", icon: "🔵", content: architecture },
        performance: { title: "Performance Audit", icon: "🟡", content: performance },
        quality: { title: "Code Quality", icon: "🟢", content: quality },
        onboarding: { title: "Onboarding Guide", icon: "⚡", content: onboarding },
      },
      generatedAt: new Date().toISOString(),
    };

    res.json(payload);
  } catch (err: unknown) {
    console.error("[multi-agent] Analysis error (%s)", err instanceof Error ? err.name : "Error");
    const message = err instanceof Error ? err.message : "Unknown error";
    res.status(500).json({ error: `Agent analysis failed: ${message}` });
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/zip" || file.originalname.endsWith(".zip")) {
      cb(null, true);
    } else {
      cb(new Error("Only .zip files are accepted"));
    }
  },
});

function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function parseGitHubRepo(input: string): { owner: string; repo: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new CloneValidationError("Please enter a valid GitHub URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CloneValidationError("Please enter a valid GitHub URL");
  }

  const hostname = parsed.hostname.toLowerCase();
  const pathParts = parsed.pathname.replace(/\/+$/, "").split("/").filter(Boolean);

  if (
    parsed.protocol !== "https:" ||
    !["github.com", "www.github.com"].includes(hostname) ||
    pathParts.length < 2
  ) {
    throw new CloneValidationError("Please enter a valid GitHub URL");
  }

  return {
    owner: pathParts[0],
    repo: pathParts[1].replace(/\.git$/i, ""),
  };
}

function buildGithubZipUrls(owner: string, repo: string): string[] {
  return [
    `https://github.com/${owner}/${repo}/archive/refs/heads/main.zip`,
    `https://github.com/${owner}/${repo}/archive/refs/heads/master.zip`,
  ];
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CloneTimeoutError("Clone timed out")), timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

function processSourceFiles(
  sourceFiles: SourceFile[],
): { sessionId: string; graphData: GraphData; warnings: string[] } {
  const files = new Map<string, string>();
  for (const file of sourceFiles) {
    files.set(file.path, file.content);
  }

  const { graph: graphData, report } = buildGraphWithReport(sourceFiles);
  const warnings: string[] = [];
  for (const file of report.tooLargeForAst) {
    warnings.push(`Parsed imports only for ${file.path}: file is larger than the AST threshold.`);
  }
  if (report.skipped.length > 0) {
    warnings.push(
      `Skipped ${report.skipped.length} file(s) by classification (ignored_dir, binary, lockfile, minified, generated, vendored, unsupported_type).`,
    );
  }
  // createSession validates the per-session node/edge caps and throws
  // GraphTooLargeError before anything is stored.
  const session = createSession(graphData, files);
  return { sessionId: session.id, graphData, warnings };
}

function envPositiveInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function zipCollectOptions(): ZipCollectOptions {
  return {
    maxCompressionRatio: envPositiveInt("ZIP_MAX_COMPRESSION_RATIO", 200),
    maxUncompressedBytes: envPositiveInt("ZIP_MAX_UNCOMPRESSED_BYTES", 1024 * 1024 * 1024),
    budgetMs: envPositiveInt("ZIP_PARSE_BUDGET_MS", 30_000),
    isSupported: isSupportedSourcePath,
  };
}

function collectSourceFilesFromZip(
  zip: AdmZip,
): { files: SourceFile[]; warnings: string[] } {
  const result = collectSourceFilesFromZipEntries(
    zip.getEntries() as unknown as ZipEntryLike[],
    zipCollectOptions(),
  );

  for (const warning of result.warnings) {
    console.warn(`[VECTRON] ZIP guard: ${warning}`);
  }

  const unsafePaths = result.skipped.filter((item) => item.reason === "unsafe_path").length;
  const bombs = result.skipped.filter((item) => item.reason === "compression_ratio").length;
  const unreadable = result.skipped.filter((item) => item.reason === "unreadable").length;
  const otherSkipped = result.skipped.length - unsafePaths - bombs - unreadable;

  if (result.skipped.length > 0) {
    console.warn(
      `[VECTRON] ZIP skipped entries: unsafePath=${unsafePaths}, compressionRatio=${bombs}, ` +
        `unreadable=${unreadable}, unsupported=${otherSkipped}. Processing ${result.files.length} source file(s).`,
    );
  } else {
    console.log(`[VECTRON] Processing ${result.files.length} source file(s).`);
  }

  return { files: result.files, warnings: result.warnings };
}

async function downloadGithubZip(owner: string, repo: string, tempZipPath: string): Promise<void> {
  const zipUrls = buildGithubZipUrls(owner, repo);

  for (const zipUrl of zipUrls) {
    try {
      const response = await withTimeout(fetch(zipUrl), GITHUB_DOWNLOAD_TIMEOUT_MS);

      if (!response.ok) {
        if (response.status === 404) {
          continue;
        }

        if (response.status === 403 || response.status === 401) {
          throw new CloneAccessError("Repository not found or is private");
        }

        throw new Error(`GitHub ZIP download failed with status ${response.status}`);
      }

      const arrayBuffer = await withTimeout(response.arrayBuffer(), GITHUB_DOWNLOAD_TIMEOUT_MS);
      const buffer = Buffer.from(arrayBuffer);
      await fs.writeFile(tempZipPath, buffer);
      return;
    } catch (error) {
      if (error instanceof CloneTimeoutError) {
        throw new CloneTooLargeError("Repository too large, try ZIP upload instead");
      }

      if (error instanceof CloneAccessError) {
        throw error;
      }

      if (error instanceof CloneTooLargeError) {
        throw error;
      }

      const message = error instanceof Error ? error.message.toLowerCase() : "";
      if (message.includes("aborted") || message.includes("timeout")) {
        throw new CloneTooLargeError("Repository too large, try ZIP upload instead");
      }
    }
  }

  throw new CloneAccessError("Repository not found or is private");
}

async function cloneGithubRepository(
  githubUrl: string,
): Promise<{ sessionId: string; graphData: GraphData; warnings: string[] }> {
  const { owner, repo } = parseGitHubRepo(githubUrl);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vectron-zip-"));
  const tempZipPath = path.join(tempDir, `${repo}.zip`);

  try {
    await downloadGithubZip(owner, repo, tempZipPath);
    const zipBuffer = await fs.readFile(tempZipPath);
    const { files: sourceFiles, warnings } = collectSourceFilesFromZip(new AdmZip(zipBuffer));

    if (sourceFiles.length === 0) {
      throw new CloneValidationError(
        "No supported JS, TS, Python, JSON, YAML, or Markdown files found in the repository",
      );
    }

    const processed = processSourceFiles(sourceFiles);
    return {
      sessionId: processed.sessionId,
      graphData: processed.graphData,
      warnings: [...warnings, ...processed.warnings],
    };
  } catch (error) {
    if (
      error instanceof CloneValidationError ||
      error instanceof CloneTimeoutError ||
      error instanceof CloneTooLargeError ||
      error instanceof GraphTooLargeError
    ) {
      throw error;
    }

    const message = error instanceof Error ? error.message.toLowerCase() : "";
    if (
      message.includes("repository not found") ||
      message.includes("authentication failed") ||
      message.includes("could not read username") ||
      message.includes("access denied") ||
      message.includes("not found")
    ) {
      throw new CloneAccessError("Repository is private or not found");
    }

    throw error;
  } finally {
    await fs.unlink(tempZipPath).catch(() => undefined);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

app.post("/api/upload", (req, res) => {
  if (!serverIngestEnabled()) {
    res.status(404).json({ error: "Server ingest is disabled. Ingest runs in the browser." });
    return;
  }
  upload.single("file")(req, res, (uploadError: unknown) => {
    if (uploadError instanceof multer.MulterError) {
      res.status(400).json({ error: `Upload failed: ${uploadError.message}` });
      return;
    }

    if (uploadError instanceof Error) {
      res.status(400).json({ error: uploadError.message });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: "No file uploaded" });
      return;
    }

    try {
      const { files: sourceFiles, warnings } = collectSourceFilesFromZip(new AdmZip(req.file.buffer));

      if (sourceFiles.length === 0) {
        res.status(422).json({
          error: "No supported JS, TS, Python, JSON, YAML, or Markdown files found in the zip",
          ...(warnings.length > 0 ? { warnings } : {}),
        });
        return;
      }

      const processed = processSourceFiles(sourceFiles);
      const allWarnings = [...warnings, ...processed.warnings];
      res.json({
        ...processed.graphData,
        sessionId: processed.sessionId,
        ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
      });
    } catch (err: unknown) {
      if (err instanceof CloneTooLargeError || err instanceof GraphTooLargeError) {
        res.status(413).json({ error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : "Unknown error";
      console.error("[VECTRON] Upload error:", message);
      res.status(500).json({ error: `Processing failed: ${message}` });
    }
  });
});

app.post("/api/clone", async (req, res) => {
  if (!serverIngestEnabled()) {
    res.status(404).json({ error: "Server ingest is disabled. Ingest runs in the browser." });
    return;
  }
  const { githubUrl } = req.body as { githubUrl?: string };

  try {
    const { sessionId, graphData, warnings } = await cloneGithubRepository(githubUrl ?? "");
    res.json({ ...graphData, sessionId, ...(warnings.length > 0 ? { warnings } : {}) });
  } catch (error) {
    if (error instanceof CloneValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }

    if (error instanceof CloneAccessError) {
      res.status(404).json({ error: error.message });
      return;
    }

    if (error instanceof CloneTooLargeError || error instanceof GraphTooLargeError) {
      res.status(413).json({ error: error.message });
      return;
    }

    if (error instanceof CloneTimeoutError) {
      res.status(408).json({ error: "Repository too large, try ZIP upload instead" });
      return;
    }

    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[VECTRON] Clone error:", message);
    res.status(500).json({ error: `Processing failed: ${message}` });
  }
});

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: `Upload failed: ${err.message}` });
    return;
  }

  const message = err instanceof Error ? err.message : "Unknown upload error";
  console.error("[VECTRON] Unhandled server error:", message);
  res.status(500).json({ error: `Processing failed: ${message}` });
});

app.get("/api/file", (req, res) => {
  const filePath = req.query.path as string;
  if (!filePath) {
    res.status(400).json({ error: "Missing path parameter" });
    return;
  }

  // Files are scoped to a session: a client may only read files from
  // the session it created, never another user's files.
  const sessionId = getSessionIdFromRequest(req);
  if (!sessionId) {
    res.status(400).json({ error: "sessionId query parameter is required" });
    return;
  }

  const lookup = lookupSession(sessionId);
  if (lookup.status === "expired") {
    res.status(410).json({ error: "Session expired. Upload or clone the repository again." });
    return;
  }
  if (lookup.status === "missing") {
    res.status(404).json({ error: "Session not found. Upload or clone the repository again." });
    return;
  }

  touchSession(sessionId);
  const content = lookup.session.files.get(filePath);
  if (content === undefined) {
    res.status(404).json({ error: "File not found in this session" });
    return;
  }

  res.json({ path: filePath, content });
});

// NOTE: The frontend SPA now owns all UI routing.
// - /      -> React landing page
// - /app   -> React app shell
// This backend should only serve API endpoints.

// Export the Express app so it can be used in serverless environments (e.g. Vercel)
// without binding to a port.
export default app;

// Only bind ports + start the MCP SSE server when running as the main process.
// In Vercel Serverless Functions, importing this module must not call listen().
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isMain = typeof require !== "undefined" && (require as any).main === module;

if (isMain) {
  app.listen(PORT, () => {
    console.log(`VECTRON server listening on port ${PORT}`);
  });

  startSessionSweeper();
  startMCPServer();
}
