import type { DetectedProcess, GraphData, GraphNode } from '../types/graph';

// The ingested ZIP File handle is kept for the whole session. File content
// is read again from the archive on demand (CodeInspector), so the page does
// not keep every source file in memory after ingest.
let archiveFile: File | null = null;
let archiveEntryNames: Map<string, string> | null = null;

export function registerLocalArchive(file: File, entryNameByPath: Map<string, string>): void {
  archiveFile = file;
  archiveEntryNames = entryNameByPath;
}

export async function readLocalFileContent(filePath: string): Promise<string | undefined> {
  if (!archiveFile || !archiveEntryNames) return undefined;
  const entryName = archiveEntryNames.get(filePath);
  if (entryName === undefined) return undefined;

  const zip = await import('@zip.js/zip.js');
  const file = archiveFile;
  const reader = new zip.ZipReader(new zip.BlobReader(file));
  try {
    const entries = await reader.getEntries();
    const entry = entries.find((item) => item.filename === entryName);
    if (!entry || entry.directory) return undefined;
    return await entry.getData(new zip.TextWriter());
  } finally {
    try {
      await reader.close();
    } catch {
      // ignore close errors
    }
  }
}

function sanitizeMermaidLabel(label: string): string {
  return label.replace(/[\[\]{}()|"]/g, '').slice(0, 80) || 'step';
}

export function detectProcessesLocally(
  graphData: GraphData,
  focusNode?: string | null,
  minimumSteps = 3,
): DetectedProcess[] {
  const nodeById = new Map(graphData.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();

  graphData.nodes.forEach((node) => {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  });

  graphData.edges.forEach((edge) => {
    outgoing.get(edge.source)?.push(edge.target);
    incoming.get(edge.target)?.push(edge.source);
  });

  const scoreNode = (nodeId: string): number => {
    const node = nodeById.get(nodeId);
    const out = outgoing.get(nodeId)?.length ?? 0;
    const inc = incoming.get(nodeId)?.length ?? 0;
    const typeBoost = node && ['function', 'method', 'class', 'python_function', 'python_class', 'file'].includes(node.type) ? 2 : 0;
    return out * 2 + inc + (node?.centrality ?? 0) * 10 + typeBoost;
  };

  const extendForward = (startId: string, maxSteps = 5): string[] => {
    const visited = new Set<string>([startId]);
    const path = [startId];
    let currentId = startId;

    while (path.length < maxSteps) {
      const nextId = (outgoing.get(currentId) ?? [])
        .filter((candidateId) => !visited.has(candidateId))
        .sort((a, b) => scoreNode(b) - scoreNode(a))[0];
      if (!nextId) break;
      path.push(nextId);
      visited.add(nextId);
      currentId = nextId;
    }

    return path;
  };

  const buildFocusedPath = (focusId: string, maxSteps = 5): string[] => {
    const prefix = (incoming.get(focusId) ?? []).sort((a, b) => scoreNode(b) - scoreNode(a))[0];
    return Array.from(new Set([...(prefix ? [prefix] : []), ...extendForward(focusId, maxSteps - (prefix ? 1 : 0))]));
  };

  const candidateIds = focusNode
    ? graphData.nodes.filter((node) => node.label === focusNode).map((node) => node.id)
    : graphData.nodes
      .filter((node) => ['file', 'function', 'method', 'class', 'python_function', 'python_class'].includes(node.type))
      .sort((a, b) => scoreNode(b.id) - scoreNode(a.id))
      .slice(0, 12)
      .map((node) => node.id);

  const processes: DetectedProcess[] = [];
  const seenSignatures = new Set<string>();

  for (const candidateId of candidateIds) {
    const pathIds = focusNode ? buildFocusedPath(candidateId) : extendForward(candidateId);
    const pathNodes = pathIds
      .map((nodeId) => nodeById.get(nodeId))
      .filter((node): node is GraphNode => Boolean(node));

    if (pathNodes.length < minimumSteps) continue;
    if (focusNode && !pathNodes.some((node) => node.label === focusNode)) continue;

    const signature = pathNodes.map((node) => node.label).join('>');
    if (seenSignatures.has(signature)) continue;
    seenSignatures.add(signature);

    const mermaidLines = ['graph TD'];
    pathNodes.forEach((node, index) => {
      mermaidLines.push(`  N${index}[${sanitizeMermaidLabel(node.label)}]`);
      if (index > 0) mermaidLines.push(`  N${index - 1} --> N${index}`);
    });

    const startNode = pathNodes[0];
    processes.push({
      name: `${sanitizeMermaidLabel(startNode.label)} Flow`,
      steps: pathNodes.length,
      entryPoint: startNode.label,
      explanation: `Local flow beginning at ${startNode.label} and following the strongest reachable dependencies in the current graph.`,
      mermaid: mermaidLines.join('\n'),
    });

    if (processes.length >= 6) break;
  }

  return processes;
}
