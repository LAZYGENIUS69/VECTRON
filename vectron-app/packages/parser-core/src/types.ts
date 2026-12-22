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
  /** Unique key inside the file (for example "Outer.Inner.run"). */
  qualifiedName?: string;
  /** Key of the owning type node, for methods. */
  ownerKey?: string;
  /** Declared return type (tree-sitter languages). */
  returnType?: string;
  /** True for static / companion / object members callable on the type. */
  isStatic?: boolean;
}

export type ParseWarningCode =
  | "syntax_error"
  | "tree_sitter_unavailable"
  | "tree_sitter_init_failed"
  | "tree_sitter_parse_failed";

export interface ParsedWarning {
  code: ParseWarningCode | string;
  message: string;
  line?: number;
}

/** How a CALLS edge was resolved. */
export type EdgeConfidence =
  /** Explicit named import (or static / alias import) fixed the target. */
  | "exact"
  /** Target is declared in the same file. */
  | "same-file"
  /** Target resolved through the Java/Kotlin package namespace. */
  | "same-package"
  /** Target found through the receiver's declared or inferred type. */
  | "receiver-type"
  /** Target found by walking the class/interface hierarchy. */
  | "supertype"
  /** Target file/package reached through a wildcard import or namespace. */
  | "imported-file"
  /** Only callable with that name in the whole graph (JS/Python fallback). */
  | "unique-global";

export interface ParsedFieldInfo {
  name: string;
  type?: string;
  /** Kotlin function-type parameter: implicit receiver type (e.g. CoroutineScope). */
  functionReceiver?: string;
  /** True when the parameter type is a function type. */
  isFunctionType?: boolean;
  /** Kotlin: parameter has a default value. */
  hasDefault?: boolean;
  /** Kotlin: vararg parameter. */
  isVararg?: boolean;
}

export interface ParsedMethodInfo {
  /** Graph node key (qualifiedName) when the callable has a node. */
  key: string;
  name: string;
  /** Owning type key for members; undefined for top-level functions. */
  ownerKey?: string;
  returnType?: string;
  params?: ParsedFieldInfo[];
  isStatic?: boolean;
  isOverride?: boolean;
  isExtension?: boolean;
  extensionReceiver?: string;
  /** Kotlin `@Deprecated(level = DeprecationLevel.ERROR)` helper: never a call target. */
  isDeprecatedError?: boolean;
}

export interface ParsedHeritage {
  name: string;
  relation: "extends" | "implements";
}

export type ParsedTypeKind =
  | "class"
  | "interface"
  | "enum"
  | "record"
  | "annotation"
  | "object";

export interface ParsedTypeInfo {
  /** Qualified key inside the file, e.g. "Outer.Inner". */
  key: string;
  name: string;
  kind: ParsedTypeKind;
  enclosingKey?: string;
  fields: ParsedFieldInfo[];
  methods: ParsedMethodInfo[];
  superTypes: ParsedHeritage[];
  isCompanion?: boolean;
  companionKey?: string;
}

export interface ParsedImportDetail {
  /** Dotted target without wildcard, e.g. "com.example.util.MathUtil.add". */
  target: string;
  alias?: string;
  wildcard?: boolean;
  isStatic?: boolean;
}

export type ParsedCallKind = "call" | "new" | "this" | "super" | "reference";

export interface ParsedCallArg {
  /** Named argument label (`foo(x = 1)`). */
  name?: string;
  /** Simple inferred argument type ("Int", "String", "B", "Function"). */
  type?: string;
  isLambda?: boolean;
}

/** Enclosing call whose lambda argument contains a call (implicit receiver). */
export interface ParsedCallLambdaRef {
  callee: string;
  callKind?: ParsedCallKind;
  receiverKind?: "this" | "super" | "type" | "value" | "expression";
  receiver?: string;
  receiverType?: string;
  receiverRootType?: string;
  receiverMembers?: string[];
  receiverRootIsLocal?: boolean;
  receiverRootIsType?: boolean;
  receiverCall?: ParsedCall;
  callerType?: string;
  argCount?: number;
  args?: ParsedCallArg[];
}

export interface ParsedCall {
  /** Caller node key (qualifiedName); null for file-level top-level calls. */
  caller: string | null;
  /** Key of the enclosing type of the caller (for this/super/field scope). */
  callerType?: string;
  callee: string;
  callKind: ParsedCallKind;
  line?: number;
  /** Raw receiver expression text when present. */
  receiver?: string;
  receiverKind?: "this" | "super" | "type" | "value" | "expression";
  /** Declared or locally inferred type text of the receiver. */
  receiverType?: string;
  /** Type text of the root identifier of a receiver chain. */
  receiverRootType?: string;
  /** Member segments after the root identifier (e.g. ["lazy"]). */
  receiverMembers?: string[];
  receiverRootIsLocal?: boolean;
  receiverRootIsType?: boolean;
  /** Argument count and simple types, used for overload selection (Kotlin). */
  argCount?: number;
  args?: ParsedCallArg[];
  /** Enclosing calls whose lambda argument contains this call (outermost first). */
  lambdaRefs?: ParsedCallLambdaRef[];
  /** Receiver is the result of another call (fluent chains). */
  receiverCall?: ParsedCall;
}

export interface ParsedTypeAlias {
  name: string;
  target: string;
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
  /** Parser family, when a language-specific parser produced this file. */
  language?: "java" | "kotlin";
  packageName?: string;
  importDetails?: ParsedImportDetail[];
  types?: ParsedTypeInfo[];
  topLevelFunctions?: ParsedMethodInfo[];
  /** Top-level (Kotlin) properties, used to resolve calls on them. */
  topLevelFields?: ParsedFieldInfo[];
  typeAliases?: ParsedTypeAlias[];
  /** Precise call records used by the project-wide resolver. */
  calls?: ParsedCall[];
  warnings?: ParsedWarning[];
}

export type NodeKind = "file" | "function";
export type EdgeKind =
  | "IMPORTS"
  | "CALLS"
  | "CONTAINS"
  | "DEFINES"
  | "EXTENDS"
  | "IMPLEMENTS"
  | "OVERRIDES"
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
  /** Qualified key for nested classes / methods (tree-sitter languages). */
  qualifiedName?: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  confidence?: EdgeConfidence;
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
