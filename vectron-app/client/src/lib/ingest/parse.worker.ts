import { parseBatch } from './parse-batch';
import type { ParseWorkerRequest, ParseWorkerResponse } from './protocol';

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ParseWorkerRequest>) => void) | null;
  postMessage: (message: ParseWorkerResponse) => void;
};

ctx.onmessage = (event) => {
  const request = event.data;
  if (!request || request.type !== 'parse') return;
  try {
    const result = parseBatch(request.files);
    ctx.postMessage({ type: 'parsed', id: request.id, result });
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      id: request.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
