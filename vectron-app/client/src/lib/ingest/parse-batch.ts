import { classifyFile } from '@vectron/parser-core/classify';
import { parseFile } from '@vectron/parser-core/parser';
import { utf8ByteLength } from '@vectron/parser-core/classify';
import type { SourceFile } from '@vectron/parser-core';
import type { ParseBatchResult } from './protocol';

/**
 * Pass 1: classify and parse one batch of files. Runs in the parse workers.
 * The classification and too-large rules match buildGraphWithReport so the
 * pool output is identical to the single-call builder.
 */
export function parseBatch(files: SourceFile[]): ParseBatchResult {
  const result: ParseBatchResult = { files: [], skipped: [], tooLargeForAst: [] };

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
