import zipWorkerSource from '@zip.js/zip.js/dist/zip-web-worker.js?raw';
import { skipReasonFor } from '@vectron/parser-core/classify';
import type { FileEntry } from '@zip.js/zip.js';
import type { SourceFile } from '@vectron/parser-core';
import type {
  IngestPhase,
  IngestProgress,
  IngestResult,
  ParsedGraphFile,
  SkippedFile,
} from './protocol';
import { WorkerPool, createInlinePool, defaultWorkerCount, type IngestPool } from './worker-pool';
import { registerLocalArchive } from '../local-cache';

/** Classic worker from raw source. Dev servers must not transform the worker file. */
let zipWorkerBlobUrl: string | null = null;
function createZipWorker(): Worker {
  if (!zipWorkerBlobUrl) {
    zipWorkerBlobUrl = URL.createObjectURL(
      new Blob([zipWorkerSource], { type: 'text/javascript' }),
    );
  }
  return new Worker(zipWorkerBlobUrl);
}

const FILES_PER_MESSAGE = 200;
const READ_CONCURRENCY = 8;
const PROGRESS_INTERVAL_MS = 100;

export interface IngestOptions {
  onProgress?: (progress: IngestProgress) => void;
  /** Called with all file paths found so far, after the first batches. */
  onFiles?: (paths: string[]) => void;
  signal?: AbortSignal;
  /** false disables zip.js web workers (tests, Node). */
  useZipWorkers?: boolean;
  maxWorkers?: number;
  filesPerMessage?: number;
  /** Pool override; tests inject an inline pool. */
  createPool?: (size: number) => IngestPool;
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function comparePath(a: { path: string }, b: { path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/**
 * Project id: sha256 of sorted (path, crc32, size) rows from the zip
 * central directory. Same archive bytes give the same id.
 */
export async function computeProjectId(
  entries: { filename: string; crc32?: number; uncompressedSize?: number }[],
): Promise<string> {
  const rows = entries
    .map((entry) => `${normalizePath(entry.filename)}\0${entry.crc32 ?? 0}\0${entry.uncompressedSize ?? 0}`)
    .sort();
  const data = new TextEncoder().encode(rows.join('\n'));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Browser ingest: stream a ZIP with zip.js BlobReader, parse files in a
 * worker pool (pass 1), resolve edges in a worker (pass 2). The File handle
 * is kept so file content is read from the archive again when needed.
 */
export async function ingestZip(file: File, options: IngestOptions = {}): Promise<IngestResult> {
  const parseStartedAt = performance.now();
  const { signal, onProgress, onFiles } = options;
  const workerCount = Math.min(8, Math.max(1, options.maxWorkers ?? defaultWorkerCount()));
  const filesPerMessage = Math.max(1, options.filesPerMessage ?? FILES_PER_MESSAGE);
  const pool: IngestPool = options.createPool
    ? options.createPool(workerCount)
    : typeof Worker !== 'undefined'
      ? new WorkerPool(workerCount)
      : createInlinePool();

  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException('Ingest canceled', 'AbortError');
  };

  let lastEmit = 0;
  const emit = (phase: IngestPhase, filesDone: number, filesTotal: number, bytes: number, force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) return;
    lastEmit = now;
    const progress: IngestProgress = { phase, filesDone, filesTotal, bytes };
    onProgress(progress);
  };

  const zip = await import('@zip.js/zip.js');
  const useZipWorkers = options.useZipWorkers ?? typeof Worker !== 'undefined';
  zip.configure(
    useZipWorkers
      ? {
          useWebWorkers: true,
          maxWorkers: workerCount,
          createWorker: () => createZipWorker(),
        }
      : { useWebWorkers: false },
  );

  const reader = new zip.ZipReader(new zip.BlobReader(file), { signal });
  try {
    const entries = (await reader.getEntries()) as FileEntry[];
    throwIfAborted();

    const fileEntries = entries
      .filter((entry) => !entry.directory)
      .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
    const filesTotal = fileEntries.length;
    if (filesTotal === 0) {
      throw new Error('No files found in the zip.');
    }

    const projectId = await computeProjectId(fileEntries);
    const entryNameByPath = new Map<string, string>();
    const preSkipped: SkippedFile[] = [];
    const candidates: { path: string; entry: FileEntry }[] = [];
    let bytes = 0;

    for (const entry of fileEntries) {
      const path = normalizePath(entry.filename);
      const size = entry.uncompressedSize ?? 0;
      entryNameByPath.set(path, entry.filename);
      const reason = skipReasonFor({ path, bytes: size });
      if (reason) {
        preSkipped.push({ path, reason, bytes: size });
        bytes += size;
      } else {
        candidates.push({ path, entry });
      }
    }

    let filesDone = preSkipped.length;
    emit('reading', filesDone, filesTotal, bytes, true);

    const parsedFiles: ParsedGraphFile[] = [];
    const parsedSkipped: SkippedFile[] = [];
    const tooLargeForAst: { path: string; bytes: number }[] = [];
    const totalBatches = Math.ceil(candidates.length / filesPerMessage);
    let nextBatch = 0;
    let batchesReported = 0;

    const runLoop = async () => {
      while (true) {
        throwIfAborted();
        const batchIndex = nextBatch;
        nextBatch += 1;
        if (batchIndex >= totalBatches) return;

        const batch = candidates.slice(batchIndex * filesPerMessage, (batchIndex + 1) * filesPerMessage);
        const files: SourceFile[] = await mapLimit(batch, READ_CONCURRENCY, async (candidate) => {
          throwIfAborted();
          const content = await candidate.entry.getData(new zip.TextWriter(), { signal });
          return { path: candidate.path, content };
        });
        throwIfAborted();

        const result = await pool.parse(files);
        throwIfAborted();

        parsedFiles.push(...result.files);
        parsedSkipped.push(...result.skipped);
        tooLargeForAst.push(...result.tooLargeForAst);
        filesDone += batch.length;
        bytes += batch.reduce((sum, candidate) => sum + (candidate.entry.uncompressedSize ?? 0), 0);
        batchesReported += 1;

        emit('parsing', filesDone, filesTotal, bytes, filesDone >= filesTotal);

        if (onFiles && batchesReported <= 2) {
          const paths = [
            ...parsedFiles.map((item) => item.path),
            ...preSkipped.map((item) => item.path),
            ...parsedSkipped.map((item) => item.path),
          ].sort();
          onFiles(paths);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, runLoop));
    throwIfAborted();
    const parseMs = Math.round(performance.now() - parseStartedAt);

    emit('resolving', filesDone, filesTotal, bytes, true);

    const input = {
      files: parsedFiles.sort(comparePath),
      skipped: [...preSkipped, ...parsedSkipped].sort(comparePath),
      tooLargeForAst: tooLargeForAst.sort(comparePath),
      totalFiles: filesTotal,
    };

    const resolveStartedAt = performance.now();
    const { graph, report } = await pool.resolve(input);
    const resolveMs = Math.round(performance.now() - resolveStartedAt);
    throwIfAborted();

    registerLocalArchive(file, entryNameByPath);
    emit('resolving', filesTotal, filesTotal, bytes, true);

    return {
      graph,
      report: {
        projectId,
        totalFiles: report.totalFiles,
        parsedFiles: report.parsedFiles,
        skippedFiles: report.skippedFiles,
        skipped: report.skipped,
        tooLargeForAst: report.tooLargeForAst,
        ambiguousCalls: report.ambiguousCalls,
        warnings: report.warnings ?? [],
        timings: { parseMs, resolveMs },
      },
    };
  } finally {
    try {
      await reader.close();
    } catch {
      // Reader already closed or aborted.
    }
    pool.dispose();
  }
}
