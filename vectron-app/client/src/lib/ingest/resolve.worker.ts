import { resolveGraph } from './resolve-batch';
import type { ResolveWorkerRequest, ResolveWorkerResponse } from './protocol';

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ResolveWorkerRequest>) => void) | null;
  postMessage: (message: ResolveWorkerResponse) => void;
};

ctx.onmessage = (event) => {
  const request = event.data;
  if (!request || request.type !== 'resolve') return;
  try {
    const result = resolveGraph(request.input);
    ctx.postMessage({ type: 'resolved', id: request.id, result });
  } catch (error) {
    ctx.postMessage({
      type: 'error',
      id: request.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
