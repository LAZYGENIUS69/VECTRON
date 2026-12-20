import type { BuildGraphResult, ParsedGraphInput, SourceFile } from '@vectron/parser-core';
import type {
  ParseBatchResult,
  ParseWorkerRequest,
  ParseWorkerResponse,
  ResolveWorkerRequest,
  ResolveWorkerResponse,
} from './protocol';

export interface IngestPool {
  parse(files: SourceFile[]): Promise<ParseBatchResult>;
  resolve(input: ParsedGraphInput): Promise<BuildGraphResult>;
  dispose(): void;
}

/** Worker count: hardwareConcurrency - 1, min 1, max 8. */
export function defaultWorkerCount(): number {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4;
  const usable = Number.isFinite(hc) && hc > 1 ? Math.floor(hc) - 1 : 1;
  return Math.min(8, Math.max(1, usable));
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class WorkerHandle {
  private worker: Worker;
  private id = 0;
  private pending = new Map<number, Pending>();

  constructor(createWorker: () => Worker) {
    this.worker = createWorker();
    this.worker.onmessage = (event: MessageEvent<{ id?: number; result?: unknown; message?: string; type?: string }>) => {
      const data = event.data;
      if (!data || typeof data.id !== 'number') return;
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.type === 'error') {
        entry.reject(new Error(data.message || 'Ingest worker failed'));
      } else {
        entry.resolve(data.result);
      }
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'Ingest worker crashed');
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
    };
  }

  request<T>(payload: Record<string, unknown>): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.worker.postMessage({ ...payload, id });
    });
  }

  terminate(): void {
    const error = new Error('Ingest canceled');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    this.worker.terminate();
  }
}

/** Browser worker pool: N parse workers plus one resolve worker. */
export class WorkerPool implements IngestPool {
  private parseWorkers: WorkerHandle[];
  private nextParse = 0;
  private resolver: WorkerHandle | null = null;

  constructor(size = defaultWorkerCount()) {
    const count = Math.max(1, size);
    this.parseWorkers = [];
    for (let i = 0; i < count; i += 1) {
      this.parseWorkers.push(
        new WorkerHandle(() => new Worker(new URL('./parse.worker.ts', import.meta.url), { type: 'module' })),
      );
    }
  }

  async parse(files: SourceFile[]): Promise<ParseBatchResult> {
    const worker = this.parseWorkers[this.nextParse % this.parseWorkers.length];
    this.nextParse += 1;
    const request: Omit<ParseWorkerRequest, 'id'> = { type: 'parse', files };
    return worker.request<ParseBatchResult>(request);
  }

  async resolve(input: ParsedGraphInput): Promise<BuildGraphResult> {
    if (!this.resolver) {
      this.resolver = new WorkerHandle(
        () => new Worker(new URL('./resolve.worker.ts', import.meta.url), { type: 'module' }),
      );
    }
    const request: Omit<ResolveWorkerRequest, 'id'> = { type: 'resolve', input };
    return this.resolver.request<BuildGraphResult>(request);
  }

  dispose(): void {
    for (const worker of this.parseWorkers) worker.terminate();
    this.parseWorkers = [];
    if (this.resolver) {
      this.resolver.terminate();
      this.resolver = null;
    }
  }
}

/** Runs the same batch functions without workers. Used by tests and as a fallback. */
export function createInlinePool(): IngestPool {
  return {
    async parse(files) {
      const { parseBatch } = await import('./parse-batch');
      return parseBatch(files);
    },
    async resolve(input) {
      const { resolveGraph } = await import('./resolve-batch');
      return resolveGraph(input);
    },
    dispose() {},
  };
}

export type { ParseWorkerResponse, ResolveWorkerResponse };
