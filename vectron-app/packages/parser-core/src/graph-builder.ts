import { classifyFile, utf8ByteLength } from "./classify.js";
import { buildGraphFromParsed, type BuildGraphResult } from "./graph-assemble.js";
import { parseFile, type ParseOptions } from "./parser.js";
import type { GraphData, ParsedFile, SkippedFile, SourceFile } from "./types.js";

export { buildGraphFromParsed } from "./graph-assemble.js";
export type {
  AmbiguousCall,
  BuildGraphResult,
  IngestReport,
  IngestWarning,
  ParsedGraphFile,
  ParsedGraphInput,
} from "./graph-assemble.js";
export type { EdgeKind, GraphData, GraphEdge, GraphNode, GraphNodeType, NodeKind } from "./types.js";

export interface BuildGraphOptions extends ParseOptions {}

export function buildGraph(files: SourceFile[], options: BuildGraphOptions = {}): GraphData {
  return buildGraphWithReport(files, options).graph;
}

export function buildGraphWithReport(
  files: SourceFile[],
  options: BuildGraphOptions = {},
): BuildGraphResult {
  const skipped: SkippedFile[] = [];
  const tooLargeForAst: { path: string; bytes: number }[] = [];
  const parsedFiles: { path: string; parsed: ParsedFile | null }[] = [];

  // Classification first: skipped entries are reported, never dropped silently.
  for (const file of files) {
    const normalized = file.path.replace(/\\/g, "/").replace(/^\.\//, "");
    const skip = classifyFile({ path: normalized, content: file.content });
    if (skip) {
      skipped.push(skip);
      continue;
    }

    const parsed = parseFile(normalized, file.content, { maxParseBytes: options.maxParseBytes });
    parsedFiles.push({ path: normalized, parsed });
    if (parsed && parsed.parsed === false) {
      tooLargeForAst.push({ path: normalized, bytes: utf8ByteLength(file.content) });
    }
  }

  return buildGraphFromParsed({
    files: parsedFiles,
    skipped,
    tooLargeForAst,
    totalFiles: files.length,
  });
}

