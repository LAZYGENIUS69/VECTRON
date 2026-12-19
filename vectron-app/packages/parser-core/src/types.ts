export type ParsedNodeType =
  | "class"
  | "method"
  | "function"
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

export type ParsedNodeEdgeKind = "DEFINES" | "CONTAINS" | "DOCUMENTS";
export type ParsedFileNodeType = "file" | "doc";

export interface ParsedNode {
  name: string;
  type: ParsedNodeType;
  edgeKind: ParsedNodeEdgeKind;
  startLine?: number;
  endLine?: number;
  /** Callees invoked inside this node only (not merely in the same file). */
  callees?: string[];
}

export interface ImportBinding {
  /** Name used at the call site in this file. */
  local: string;
  /** Name as exported by the source module ("default" / "*" for those forms). */
  imported: string;
  source: string;
}

export interface ParsedFile {
  filePath: string;
  fileNodeType: ParsedFileNodeType;
  nodes: ParsedNode[];
  imports: string[];
  callees: string[];
  importBindings: ImportBinding[];
  /** Callees at module top level, outside any named function. */
  topLevelCallees: string[];
  /**
   * True when callees are attributed to individual callers (JS/TS, Python).
   * False for the line-based parsers, where only the per-file list exists
   * and graph-builder falls back to it.
   */
  hasPerCallerCallees: boolean;
  /**
   * False when the file was not AST-parsed (for example it was larger than
   * the AST threshold). The file is still in the graph: `imports` is filled
   * by an import-only scan and `reason` says why.
   */
  parsed: boolean;
  reason?: string;
}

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

export interface SourceFile {
  path: string;
  content: string;
}

export type SkipReason =
  | "ignored_dir"
  | "binary"
  | "lockfile"
  | "minified"
  | "generated"
  | "vendored"
  | "unsupported_type";

export interface SkippedFile {
  path: string;
  reason: SkipReason;
  bytes: number;
}
