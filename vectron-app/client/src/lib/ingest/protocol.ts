import type {
  AmbiguousCall,
  BuildGraphResult,
  GraphData,
  IngestWarning,
  ParsedGraphFile,
  ParsedGraphInput,
  SkippedFile,
  SourceFile,
} from '@vectron/parser-core';

export type {
  AmbiguousCall,
  BuildGraphResult,
  GraphData,
  IngestWarning,
  ParsedGraphFile,
  ParsedGraphInput,
  SkippedFile,
  SourceFile,
};

export type IngestPhase = 'reading' | 'parsing' | 'resolving';

export interface IngestProgress {
  phase: IngestPhase;
  filesDone: number;
  filesTotal: number;
  bytes: number;
}

/** Wall-clock time per ingest phase. Layout time is added after layout ends. */
export interface IngestTimings {
  parseMs: number;
  resolveMs: number;
  layoutMs?: number;
}

/** Index report shown after ingest. Builds on the parser report. */
export interface IngestReport {
  /** sha256 of sorted (path, crc32, size) from the zip central directory. */
  projectId: string;
  totalFiles: number;
  parsedFiles: number;
  skippedFiles: number;
  skipped: SkippedFile[];
  tooLargeForAst: { path: string; bytes: number }[];
  ambiguousCalls: AmbiguousCall[];
  warnings: IngestWarning[];
  timings?: IngestTimings;
}

export interface IngestResult {
  graph: GraphData;
  report: IngestReport;
}

export interface ParseBatchResult {
  files: ParsedGraphFile[];
  skipped: SkippedFile[];
  tooLargeForAst: { path: string; bytes: number }[];
}

export interface ParseWorkerRequest {
  type: 'parse';
  id: number;
  files: SourceFile[];
}

export type ParseWorkerResponse =
  | { type: 'parsed'; id: number; result: ParseBatchResult }
  | { type: 'error'; id: number; message: string };

export interface ResolveWorkerRequest {
  type: 'resolve';
  id: number;
  input: ParsedGraphInput;
}

export type ResolveWorkerResponse =
  | { type: 'resolved'; id: number; result: BuildGraphResult }
  | { type: 'error'; id: number; message: string };
