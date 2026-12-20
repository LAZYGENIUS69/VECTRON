import { buildGraphFromParsed } from '@vectron/parser-core/graph-assemble';
import type { BuildGraphResult, ParsedGraphInput } from '@vectron/parser-core';

/** Pass 2: build nodes and edges from parsed files. No Babel is loaded. */
export function resolveGraph(input: ParsedGraphInput): BuildGraphResult {
  return buildGraphFromParsed(input);
}
