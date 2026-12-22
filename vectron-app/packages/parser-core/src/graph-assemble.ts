import { resolveLanguageFiles } from "./lang-resolve.js";
import { basename, dirname, extractModule, joinPath } from "./path.js";
import type {
  EdgeConfidence,
  EdgeKind,
  GraphData,
  GraphEdge,
  GraphNode,
  GraphNodeType,
  NodeKind,
  ParsedFile,
  SkippedFile,
} from "./types.js";

export type { EdgeKind, GraphData, GraphEdge, GraphNode, GraphNodeType, NodeKind } from "./types.js";

/** One file after pass 1 (classification + parsing). */
export interface ParsedGraphFile {
  path: string;
  parsed: ParsedFile | null;
}

/** Pass 1 output, consumed by pass 2 (edge resolution). */
export interface ParsedGraphInput {
  files: ParsedGraphFile[];
  skipped: SkippedFile[];
  tooLargeForAst: { path: string; bytes: number }[];
  /** All files seen in the archive, including skipped ones. */
  totalFiles: number;
}

export interface AmbiguousCall {
  file: string;
  callee: string;
  /** Number of same-named callables across the graph. */
  candidates: number;
}

export interface IngestWarning {
  path: string;
  code: string;
  message: string;
  line?: number;
}

export interface IngestReport {
  /** Total files passed to the builder. */
  totalFiles: number;
  /** Files that were parsed (or got the import-only fallback). */
  parsedFiles: number;
  /** Files skipped by classification (never silently dropped). */
  skippedFiles: number;
  /** Files skipped by classification, with a reason and byte size. */
  skipped: SkippedFile[];
  /** JS/TS files over VECTRON_MAX_PARSE_BYTES: in the graph, import-only scan. */
  tooLargeForAst: { path: string; bytes: number }[];
  /** Calls with no import scope and several same-named targets: no edge emitted. */
  ambiguousCalls: AmbiguousCall[];
  /** Parse warnings (syntax errors, line-parser fallback, ...). */
  warnings: IngestWarning[];
}

export interface BuildGraphResult {
  graph: GraphData;
  report: IngestReport;
}

let _seq = 0;
function uid(prefix: string): string {
  return `${prefix}_${++_seq}`;
}

function resolveRelativePythonImport(importerPath: string, specifier: string): string {
  const normalized = specifier.replace(/\.+/g, (dots) => `__DOTS__${dots.length}__`);
  if (!normalized.startsWith("__DOTS__")) return specifier.replace(/\./g, "/");

  const parts = normalized.split("/");
  const first = parts[0];
  const dotCount = Number(first.replace(/[^0-9]/g, "")) || 1;
  const remainder = specifier.slice(dotCount).replace(/\./g, "/");
  const baseParts = dirname(importerPath)
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const keepLength = Math.max(0, baseParts.length - (dotCount - 1));
  const rootPath = baseParts.slice(0, keepLength).join("/");
  return [rootPath, remainder].filter(Boolean).join("/");
}

const EXTENSION_CANDIDATES = [
  "",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py",
  ".java", ".kt", ".kts",
  ".json", ".yaml", ".yml", ".md", ".xml",
  "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
  "/__init__.py",
];

export interface ImportResolver {
  (importerPath: string, specifier: string): string | null;
}

/**
 * Builds a memoized import resolver for one set of known file paths.
 *
 * Bare specifiers used to scan every known path for every call. The suffix
 * index maps "name + extension" to the unique matching file (or null when
 * several files match), so each bare lookup is a map read. Results, including
 * misses, are cached per importer and specifier.
 */
export function createImportResolver(knownPaths: Set<string>): ImportResolver {
  let bareIndex: Map<string, string | null> | null = null;
  const cache = new Map<string, string | null>();

  const buildBareIndex = (): Map<string, string | null> => {
    if (bareIndex) return bareIndex;
    const index = new Map<string, string | null>();
    for (const known of knownPaths) {
      for (const extension of EXTENSION_CANDIDATES) {
        if (!extension || !known.endsWith(extension)) continue;
        const stem = known.slice(0, known.length - extension.length);
        const slash = stem.lastIndexOf("/");
        const segment = slash === -1 ? stem : stem.slice(slash + 1);
        if (!segment) continue;
        const key = `${segment}${extension}`;
        if (!index.has(key)) {
          index.set(key, known);
        } else if (index.get(key) !== known) {
          index.set(key, null);
        }
      }
    }
    bareIndex = index;
    return index;
  };

  return (importerPath: string, specifier: string): string | null => {
    const cacheKey = `${importerPath}\0${specifier}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;

    let resolved: string | null = null;
    let bases: string[] = [];

    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const base = dirname(importerPath);
      bases = [joinPath(base, specifier)];
    } else if (/^\.+[A-Za-z0-9_.-]*$/.test(specifier)) {
      bases = [resolveRelativePythonImport(importerPath, specifier)];
    } else if (specifier.includes(".")) {
      bases = [specifier.replace(/\./g, "/")];
    } else {
      bases = [specifier];
    }

    for (const baseCandidate of bases) {
      for (const extension of EXTENSION_CANDIDATES) {
        const candidate = `${baseCandidate}${extension}`.replace(/\\/g, "/");
        if (knownPaths.has(candidate)) {
          resolved = candidate;
          break;
        }
      }
      if (resolved) break;
    }

    // Bare module names (e.g. Python `from payments import handle_request`
    // for src/payments.py): accept only an unambiguous suffix match.
    if (!resolved && !specifier.startsWith(".") && !specifier.includes("/")) {
      const index = buildBareIndex();
      const matches = new Set<string>();
      let ambiguous = false;
      for (const extension of EXTENSION_CANDIDATES) {
        if (!extension) continue;
        const key = `${specifier}${extension}`;
        if (!index.has(key)) continue;
        const match = index.get(key);
        if (match === null) {
          ambiguous = true;
          break;
        }
        if (match) matches.add(match);
      }
      if (!ambiguous && matches.size === 1) resolved = [...matches][0];
    }

    cache.set(cacheKey, resolved);
    return resolved;
  };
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

/**
 * Pass 2: turn parsed files into nodes, IMPORTS edges and scope-resolved
 * CALLS edges. No parsing happens here, so a worker can run it without
 * loading Babel.
 */
export function buildGraphFromParsed(input: ParsedGraphInput): BuildGraphResult {
  _seq = 0;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const fileNodeMap = new Map<string, string>();
  const knownPaths = new Set<string>();
  const parsedByPath = new Map<string, ParsedFile | null>();

  for (const file of input.files) {
    knownPaths.add(file.path);
    parsedByPath.set(file.path, file.parsed);
  }
  const resolveImport = createImportResolver(knownPaths);

  for (const file of input.files) {
    const nodeId = uid("file");
    const mod = extractModule(file.path);
    const parsed = parsedByPath.get(file.path);

    fileNodeMap.set(file.path, nodeId);
    nodes.push({
      id: nodeId,
      label: basename(file.path),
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
  // "filePath\0qualifiedName" -> node id, for tree-sitter Java/Kotlin files
  const nodeIdByKey = new Map<string, string>();
  const warnings: IngestWarning[] = [];

  for (const file of input.files) {
    const parsed = parsedByPath.get(file.path);
    if (!parsed) continue;

    const fileNodeId = fileNodeMap.get(file.path)!;
    // Same module as the file node, without scanning the whole nodes array.
    const mod = extractModule(file.path);
    const isLangFile = Boolean(parsed.language && parsed.calls);
    for (const warning of parsed.warnings ?? []) {
      warnings.push({
        path: file.path,
        code: warning.code,
        message: warning.message,
        ...(warning.line !== undefined ? { line: warning.line } : {}),
      });
    }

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
        ...(parsedNode.qualifiedName ? { qualifiedName: parsedNode.qualifiedName } : {}),
      });

      if (parsedNode.type !== "import") {
        const nodeKey = parsedNode.qualifiedName ?? parsedNode.name;
        if (isLangFile) nodeIdByKey.set(`${file.path}\0${nodeKey}`, nodeId);
        else nodeIdByFileAndName.set(`${file.path}\0${parsedNode.name}`, nodeId);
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

    if (!isLangFile) {
      parsed.imports.forEach((specifier) => {
        const targetPath = resolveImport(file.path, specifier);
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

  const ambiguousSeen = new Set<string>();
  const ambiguousCalls: AmbiguousCall[] = [];

  // Java/Kotlin: resolve precise call records project-wide.
  const languageFiles = input.files.filter(
    (file): file is ParsedGraphFile & { parsed: ParsedFile } => Boolean(file.parsed?.language && file.parsed.calls),
  );
  if (languageFiles.length) {
    const langEdges = new Map<string, GraphEdge>();
    const confidenceRank: Record<EdgeConfidence, number> = {
      exact: 6,
      "same-file": 5,
      "same-package": 4,
      "receiver-type": 3,
      supertype: 2,
      "imported-file": 1,
      "unique-global": 0,
    };
    const addLangEdge = (sourceId: string, targetId: string, kind: EdgeKind, confidence?: EdgeConfidence) => {
      if (sourceId === targetId) return;
      const key = `${sourceId}\0${targetId}\0${kind}`;
      const existing = langEdges.get(key);
      if (existing) {
        if (
          kind === "CALLS" &&
          confidence &&
          existing.confidence &&
          confidenceRank[confidence] > confidenceRank[existing.confidence]
        ) {
          existing.confidence = confidence;
        }
        return;
      }
      const edge: GraphEdge = {
        id: uid("e"),
        source: sourceId,
        target: targetId,
        kind,
        ...(confidence ? { confidence } : {}),
      };
      langEdges.set(key, edge);
      edges.push(edge);
    };
    resolveLanguageFiles({
      files: languageFiles.map((file) => ({ path: file.path, parsed: file.parsed })),
      resolveImport,
      fileNodeId: (path) => fileNodeMap.get(path),
      nodeIdFor: (path, key) => nodeIdByKey.get(`${path}\0${key}`),
      addEdge: addLangEdge,
      addAmbiguous: (file, callee, candidates) => {
        const key = `${file}\0${callee}`;
        if (ambiguousSeen.has(key)) return;
        ambiguousSeen.add(key);
        ambiguousCalls.push({ file, callee, candidates });
      },
    });
  }

  for (const file of input.files) {
    const parsed = parsedByPath.get(file.path);
    if (!parsed) continue;
    if (parsed.language && parsed.calls) continue;
    const fileNodeId = fileNodeMap.get(file.path)!;

    const importedFilePaths = new Set<string>();
    for (const specifier of parsed.imports) {
      const targetPath = resolveImport(file.path, specifier);
      if (targetPath) importedFilePaths.add(targetPath);
    }
    const bindingByLocal = new Map(parsed.importBindings.map((b) => [b.local, b]));

    const resolveCallee = (callee: string): string[] => {
      const binding = bindingByLocal.get(callee);
      if (binding) {
        if (binding.imported === "default" || binding.imported === "*") return [];
        const sourcePath = resolveImport(file.path, binding.source);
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

      const key = `${file.path}\0${callee}`;
      if (!ambiguousSeen.has(key)) {
        ambiguousSeen.add(key);
        ambiguousCalls.push({ file: file.path, callee, candidates: candidates.length });
      }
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
            node.filePath === file.path,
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

  // Loop instead of Math.max(...values): spreading 200k+ values overflows the stack.
  let maxDegree = 1;
  for (const value of outDegree.values()) {
    if (value > maxDegree) maxDegree = value;
  }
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

  const report: IngestReport = {
    totalFiles: input.totalFiles,
    parsedFiles: input.files.length,
    skippedFiles: input.skipped.length,
    skipped: input.skipped,
    tooLargeForAst: input.tooLargeForAst,
    ambiguousCalls,
    warnings,
  };

  return { graph: { nodes, edges, crossModuleEdges }, report };
}
