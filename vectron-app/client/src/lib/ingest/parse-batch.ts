import { classifyFile } from '@vectron/parser-core/classify';
import { parseFile } from '@vectron/parser-core/parser';
import { utf8ByteLength } from '@vectron/parser-core/classify';
import type { SourceFile } from '@vectron/parser-core';
import type { ParseBatchResult } from './protocol';
import { ensureTreeSitterForFiles } from './treesitter-env';

/**
 * Pass 1: classify and parse one batch of files. Runs in the parse workers.
 * The classification and too-large rules match buildGraphWithReport so the
 * pool output is identical to the single-call builder.
 *
 * The tree-sitter WASM runtime and grammars load lazily: only a batch with
 * `.java`/`.kt`/`.kts` files triggers a load. A failed load falls back to the
 * line parsers and adds a warning on each affected file.
 */
export async function parseBatch(files: SourceFile[]): Promise<ParseBatchResult> {
  const result: ParseBatchResult = { files: [], skipped: [], tooLargeForAst: [] };
  await ensureTreeSitterForFiles(files.map((file) => file.path));

  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    const skip = classifyFile({ path: normalized, content: file.content });
    if (skip) {
      result.skipped.push(skip);
      continue;
    }

    const parsed = parseFile(normalized, file.content);
    result.files.push({ path: normalized, parsed });
    if (parsed && parsed.parsed === false) {
      result.tooLargeForAst.push({ path: normalized, bytes: utf8ByteLength(file.content) });
    }
  }

  return result;
}
