import type { GraphData, GraphNode } from '../types/graph';

function tokenize(text: string): string[] {
    return (text || '')
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((t) => t.length > 1);
}

function nodeText(node: GraphNode): string {
    return `${node.label} ${node.filePath} ${node.type} ${node.module}`;
}

// Simple PageRank-lite: degree-based importance, normalized 0..1.
function pageRank(graph: GraphData): Map<string, number> {
    const degree = new Map<string, number>();
    graph.nodes.forEach((n) => degree.set(n.id, 0));
    graph.edges.forEach((e) => {
        degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
        degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    });
    const max = Math.max(1, ...Array.from(degree.values()));
    const out = new Map<string, number>();
    graph.nodes.forEach((n) => out.set(n.id, (degree.get(n.id) ?? 0) / max));
    return out;
}

function searchSeeds(graph: GraphData, question: string, pr: Map<string, number>): GraphNode[] {
    const qTokens = tokenize(question);
    const scored = graph.nodes.map((node) => {
        const text = nodeText(node).toLowerCase();
        let score = pr.get(node.id) ?? 0;
        for (const t of qTokens) {
            if (text.includes(t)) score += 2;
            if (node.label.toLowerCase().includes(t)) score += 3;
        }
        return { node, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 20).map((s) => s.node);
}

function expandNeighbors(graph: GraphData, seeds: GraphNode[], hops: number): Set<string> {
    const idSet = new Set<string>(seeds.map((n) => n.id));
    const adj = new Map<string, string[]>();
    graph.nodes.forEach((n) => adj.set(n.id, []));
    graph.edges.forEach((e) => {
        adj.get(e.source)?.push(e.target);
        adj.get(e.target)?.push(e.source);
    });
    let frontier = seeds.map((n) => n.id);
    for (let h = 0; h < hops; h++) {
        const next: string[] = [];
        for (const id of frontier) {
            for (const nb of adj.get(id) ?? []) {
                if (!idSet.has(nb)) {
                    idSet.add(nb);
                    next.push(nb);
                }
            }
        }
        frontier = next;
        if (frontier.length === 0) break;
    }
    return idSet;
}

function nodeLine(node: GraphNode): string {
    return `id: ${node.id} | label: ${node.label} | type: ${node.type} | file: ${node.filePath}`;
}

function formatNodes(graph: GraphData, ids: Set<string>): string {
    const idToNode = new Map(graph.nodes.map((n) => [n.id, n]));
    const lines = Array.from(ids)
        .map((id) => idToNode.get(id))
        .filter((n): n is GraphNode => Boolean(n))
        .map(nodeLine);
    const edges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
    const edgeLines = edges.map((e) => {
        const s = idToNode.get(e.source)?.label ?? e.source;
        const t = idToNode.get(e.target)?.label ?? e.target;
        return `${s} --${e.kind}--> ${t}`;
    });
    return `NODES:\n${lines.join('\n') || 'None'}\n\nEDGES:\n${edgeLines.join('\n') || 'None'}`;
}

export function buildQueryContext(graph: GraphData, question: string, tokenBudget = 4000): string {
    const pr = pageRank(graph);
    const seeds = searchSeeds(graph, question, pr);
    const ids = expandNeighbors(graph, seeds, 2);
    // Trim to budget (approx 4 chars per token).
    const charBudget = tokenBudget * 4;
    let result = formatNodes(graph, ids);
    if (result.length > charBudget) {
        // Reduce: keep only seeds + 1-hop.
        const ids2 = expandNeighbors(graph, seeds, 1);
        result = formatNodes(graph, ids2);
        if (result.length > charBudget) {
            result = result.slice(0, charBudget) + '\n... [truncated]';
        }
    }
    return result;
}

export function buildNodeContext(graph: GraphData, nodeId: string, tokenBudget = 2000): string {
    const node = graph.nodes.find((n) => n.id === nodeId);
    if (!node) return '';
    const ids = expandNeighbors(graph, [node], 1);
    const text = formatNodes(graph, ids);
    const charBudget = tokenBudget * 4;
    return text.length > charBudget ? text.slice(0, charBudget) + '\n... [truncated]' : text;
}

export function buildReportContext(graph: GraphData, tokenBudget = 4000): string {
    // Aggregates: top modules, hotspots, cycle counts.
    const degree = new Map<string, number>();
    graph.nodes.forEach((n) => degree.set(n.id, 0));
    graph.edges.forEach((e) => {
        degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
        degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    });
    const hotspots = [...graph.nodes]
        .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
        .slice(0, 10)
        .map((n) => `${n.label} (${degree.get(n.id) ?? 0} connections)`)
        .join('\n');

    // Module counts.
    const moduleCounts = new Map<string, number>();
    graph.nodes.forEach((n) => {
        const m = n.module || 'root';
        moduleCounts.set(m, (moduleCounts.get(m) ?? 0) + 1);
    });
    const topModules = Array.from(moduleCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([m, c]) => `${m}: ${c} nodes`)
        .join('\n');

    // Simple cycle count: count edges where target appears before source in a topo? Use back-edge heuristic: count edges (u->v) where v is ancestor? Approx: count unique nodes in cycles via SCC-ish: count nodes with self-loop or 2-cycles.
    let cycleEdges = 0;
    const edgeSet = new Set(graph.edges.map((e) => `${e.source}->${e.target}`));
    graph.edges.forEach((e) => {
        if (edgeSet.has(`${e.target}->${e.source}`)) cycleEdges += 1;
    });
    cycleEdges = Math.floor(cycleEdges / 2);

    const stats = `Total files: ${graph.nodes.filter((n) => n.type === 'file').length}\nTotal functions: ${graph.nodes.filter((n) => n.type === 'function' || n.type === 'method').length}\nTop modules:\n${topModules}\nHotspots:\n${hotspots}\nEstimated 2-cycles: ${cycleEdges}`;

    const context = `${stats}\n\n${formatNodes(graph, new Set(graph.nodes.slice(0, 50).map((n) => n.id)))}`;
    const charBudget = tokenBudget * 4;
    return context.length > charBudget ? context.slice(0, charBudget) + '\n... [truncated]' : context;
}

export function buildAgentContext(graph: GraphData, tokenBudget = 4000): string {
    return buildReportContext(graph, tokenBudget);
}