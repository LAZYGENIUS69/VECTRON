import path from "path";
import { parseFile } from "./parser";

export type NodeKind = "file" | "function";
export type EdgeKind =
  | "IMPORTS"
  | "CALLS"
  | "CONTAINS"
  | "DEFINES"
  | "EXTENDS"
  | "DOCUMENTS";

export type GraphNodeType =
  | "file"
  | "function"
  | "class"
  | "method"
  | "import"
  | "python_function"
  | "python_class"
  | "java_class"
  | "java_interface"
  | "java_enum"
  | "java_method"
  | "kotlin_class"
  | "kotlin_fun"
  | "kotlin_object"
  | "android_component"
  | "config"
  | "doc";

export interface GraphNode {
  id: string;
  label: string;
  type: GraphNodeType;
  fileId: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  centrality: number;
  module: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  crossModuleEdges: number;
}

let _seq = 0;
function uid(prefix: string): string {
  return `${prefix}_${++_seq}`;
}

function extractModule(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  if (parts.length > 1) return parts[0];
  return "root";
}

function resolveRelativePythonImport(importerPath: string, specifier: string): string {
  const normalized = specifier.replace(/\.+/g, (dots) => `__DOTS__${dots.length}__`);
  if (!normalized.startsWith("__DOTS__")) return specifier.replace(/\./g, "/");

  const parts = normalized.split("/");
  const first = parts[0];
  const dotCount = Number(first.replace(/[^0-9]/g, "")) || 1;
  const remainder = specifier.slice(dotCount).replace(/\./g, "/");
  const baseParts = path.dirname(importerPath).replace(/\\/g, "/").split("/");
  const keepLength = Math.max(0, baseParts.length - (dotCount - 1));
  const rootPath = baseParts.slice(0, keepLength).join("/");
  return [rootPath, remainder].filter(Boolean).join("/");
}

function resolveImport(importerPath: string, specifier: string, knownPaths: Set<string>): string | null {
  const extensionCandidates = [
    "",
    ".ts", ".tsx", ".js", ".jsx",
    ".py",
    ".java", ".kt", ".kts",
    ".json", ".yaml", ".yml", ".md", ".xml",
    "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
    "/__init__.py",
  ];

  let bases: string[] = [];

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const base = path.dirname(importerPath);
    bases = [path.join(base, specifier).replace(/\\/g, "/")];
  } else if (/^\.+[A-Za-z0-9_.-]*$/.test(specifier)) {
    bases = [resolveRelativePythonImport(importerPath, specifier)];
  } else if (specifier.includes(".")) {
    bases = [specifier.replace(/\./g, "/")];
  } else {
    bases = [specifier];
  }

  for (const baseCandidate of bases) {
    for (const extension of extensionCandidates) {
      const candidate = `${baseCandidate}${extension}`.replace(/\\/g, "/");
      if (knownPaths.has(candidate)) return candidate;
    }
  }

  // Bare module names (e.g. Python `from payments import handle_request`
  // for src/payments.py): accept only an unambiguous suffix match.
  if (!specifier.startsWith(".") && !specifier.includes("/")) {
    const matches = new Set<string>();
    for (const known of knownPaths) {
      for (const extension of extensionCandidates) {
        if (extension && known.endsWith(`/${specifier}${extension}`)) {
          matches.add(known);
        }
      }
    }
    if (matches.size === 1) return [...matches][0];
  }

  return null;
}

const CALLABLE_NODE_TYPES = new Set<GraphNodeType>([
  "function",
  "method",
  "python_function",
  "python_class",
  "java_class",
  "java_method",
  "java_interface",
  "kotlin_class",
  "kotlin_fun",
  "kotlin_object",
]);

const NON_FILE_NODE_TYPES = new Set<GraphNodeType>([
  "function",
  "class",
  "method",
  "import",
  "python_function",
  "python_class",
  "java_class",
  "java_interface",
  "java_enum",
  "java_method",
  "kotlin_class",
  "kotlin_fun",
  "kotlin_object",
  "android_component",
  "config",
  "doc",
]);

export function buildGraph(files: { path: string; content: string }[]): GraphData {
  _seq = 0;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const fileNodeMap = new Map<string, string>();
  const knownPaths = new Set(files.map((file) => file.path));
  const parsedFiles = new Map<string, ReturnType<typeof parseFile>>();

  files.forEach((file) => {
    parsedFiles.set(file.path, parseFile(file.path, file.content));
  });

  for (const file of files) {
    const nodeId = uid("file");
    const mod = extractModule(file.path);
    const parsed = parsedFiles.get(file.path);

    fileNodeMap.set(file.path, nodeId);
    nodes.push({
      id: nodeId,
      label: path.basename(file.path),
      type: parsed?.fileNodeType === "doc" ? "doc" : "file",
      fileId: file.path,
      filePath: file.path,
      centrality: 0,
      module: mod,
    });
  }

  // name -> every callable with that name, with the file defining it
  const callablesByName = new Map<string, { id: string; filePath: string }[]>();
  // "filePath\0name" -> node id, for per-caller attribution
  const nodeIdByFileAndName = new Map<string, string>();

  for (const file of files) {
    const parsed = parsedFiles.get(file.path);
    if (!parsed) continue;

    const fileNodeId = fileNodeMap.get(file.path)!;
    const fileNode = nodes.find((node) => node.id === fileNodeId);
    const mod = fileNode?.module ?? "root";

    for (const parsedNode of parsed.nodes) {
      const nodeId = uid("node");
      nodes.push({
        id: nodeId,
        label: parsedNode.name,
        type: parsedNode.type,
        fileId: file.path,
        filePath: file.path,
        startLine: parsedNode.startLine,
        endLine: parsedNode.endLine,
        centrality: 0,
        module: mod,
      });

      if (parsedNode.type !== "import") {
        nodeIdByFileAndName.set(`${file.path}\0${parsedNode.name}`, nodeId);
      }

      if (CALLABLE_NODE_TYPES.has(parsedNode.type)) {
        if (!callablesByName.has(parsedNode.name)) {
          callablesByName.set(parsedNode.name, []);
        }
        callablesByName.get(parsedNode.name)!.push({ id: nodeId, filePath: file.path });
      }

      if (parsedNode.type !== "import") {
        edges.push({
          id: uid("e"),
          source: fileNodeId,
          target: nodeId,
          kind: parsedNode.edgeKind,
        });
      }
    }

    parsed.imports.forEach((specifier) => {
      const targetPath = resolveImport(file.path, specifier, knownPaths);
      if (!targetPath) return;

      const targetId = fileNodeMap.get(targetPath);
      if (!targetId || targetId === fileNodeId) return;

      edges.push({
        id: uid("e"),
        source: fileNodeId,
        target: targetId,
        kind: "IMPORTS",
      });
    });

  }

  // CALLS edges, resolved by scope rather than by name alone.
  //
  // Resolution order for a callee used in file F:
  //   1. An import binding in F (including aliases): only the callable of
  //      the imported name in the resolved source file. A binding to an
  //      external/unresolved module produces no edge -- never a same-named
  //      function elsewhere in the graph.
  //   2. A callable with that name defined in F itself.
  //   3. Callables with that name in files F imports (covers namespace /
  //      default / member calls, e.g. payments.handleRequest()).
  //   4. The single callable with that name in the whole graph, if unique.
  //   5. Otherwise the name is ambiguous and no edge is emitted. Linking
  //      every same-named function (the old behaviour) made blast radius
  //      flag files that never touch the changed code; a missing edge for
  //      a genuinely ambiguous call is the safer error for this tool.
  const seenCallEdges = new Set<string>();
  const addCallEdge = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    const key = `${sourceId}\0${targetId}`;
    if (seenCallEdges.has(key)) return;
    seenCallEdges.add(key);
    edges.push({ id: uid("e"), source: sourceId, target: targetId, kind: "CALLS" });
  };

  for (const file of files) {
    const parsed = parsedFiles.get(file.path);
    if (!parsed) continue;
    const fileNodeId = fileNodeMap.get(file.path)!;

    const importedFilePaths = new Set<string>();
    for (const specifier of parsed.imports) {
      const targetPath = resolveImport(file.path, specifier, knownPaths);
      if (targetPath) importedFilePaths.add(targetPath);
    }
    const bindingByLocal = new Map(parsed.importBindings.map((b) => [b.local, b]));

    const resolveCallee = (callee: string): string[] => {
      const binding = bindingByLocal.get(callee);
      if (binding) {
        if (binding.imported === "default" || binding.imported === "*") return [];
        const sourcePath = resolveImport(file.path, binding.source, knownPaths);
        if (!sourcePath) return [];
        return (callablesByName.get(binding.imported) ?? [])
          .filter((c) => c.filePath === sourcePath)
          .map((c) => c.id);
      }

      const candidates = callablesByName.get(callee) ?? [];
      if (!candidates.length) return [];

      const sameFile = candidates.filter((c) => c.filePath === file.path);
      if (sameFile.length) return sameFile.map((c) => c.id);

      const inImported = candidates.filter((c) => importedFilePaths.has(c.filePath));
      if (inImported.length) return inImported.map((c) => c.id);

      if (candidates.length === 1) return [candidates[0].id];
      return [];
    };

    if (parsed.hasPerCallerCallees) {
      // Each function is a source only for the callees inside it.
      for (const parsedNode of parsed.nodes) {
        if (!parsedNode.callees?.length) continue;
        const sourceId = nodeIdByFileAndName.get(`${file.path}\0${parsedNode.name}`);
        if (!sourceId) continue;
        for (const callee of parsedNode.callees) {
          resolveCallee(callee).forEach((targetId) => addCallEdge(sourceId, targetId));
        }
      }
      // Module top-level calls belong to the file node.
      for (const callee of parsed.topLevelCallees) {
        resolveCallee(callee).forEach((targetId) => addCallEdge(fileNodeId, targetId));
      }
    } else {
      // Line-based parsers (Java/Kotlin) only know callees per file, so
      // every callable in the file remains a possible source -- but the
      // target is still scope-resolved instead of name-matched globally.
      const sourceNodeIds = nodes
        .filter(
          (node) =>
            NON_FILE_NODE_TYPES.has(node.type) &&
            node.type !== "import" &&
            node.filePath === file.path
        )
        .map((node) => node.id);
      for (const callee of parsed.callees) {
        const targetIds = resolveCallee(callee);
        for (const sourceId of sourceNodeIds) {
          targetIds.forEach((targetId) => addCallEdge(sourceId, targetId));
        }
      }
    }
  }

  const outDegree = new Map<string, number>();
  nodes.forEach((node) => outDegree.set(node.id, 0));
  edges.forEach((edge) => {
    outDegree.set(edge.source, (outDegree.get(edge.source) ?? 0) + 1);
  });

  const maxDegree = Math.max(1, ...outDegree.values());
  nodes.forEach((node) => {
    node.centrality = (outDegree.get(node.id) ?? 0) / maxDegree;
  });

  const nodeModuleMap = new Map<string, string>();
  nodes.forEach((node) => nodeModuleMap.set(node.id, node.module));

  let crossModuleEdges = 0;
  edges.forEach((edge) => {
    const srcMod = nodeModuleMap.get(edge.source);
    const tgtMod = nodeModuleMap.get(edge.target);
    if (srcMod && tgtMod && srcMod !== tgtMod) {
      crossModuleEdges++;
    }
  });

  return { nodes, edges, crossModuleEdges };
}
