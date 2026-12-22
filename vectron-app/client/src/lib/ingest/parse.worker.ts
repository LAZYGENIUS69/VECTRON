import { parseBatch } from './parse-batch';
import type { ParseWorkerRequest, ParseWorkerResponse } from './protocol';

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ParseWorkerRequest>) => void) | null;
  postMessage: (message: ParseWorkerResponse) => void;
};

// Requests run one at a time: tree-sitter init is shared per worker and the
// WASM parser objects are not re-entrant.
let queue: Promise<void> = Promise.resolve();

ctx.onmessage = (event) => {
  const request = event.data;
  if (!request || request.type !== 'parse') return;
  queue = queue.then(async () => {
    try {
      const result = await parseBatch(request.files);
      ctx.postMessage({ type: 'parsed', id: request.id, result });
    } catch (error) {
      ctx.postMessage({
        type: 'error',
        id: request.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
};
