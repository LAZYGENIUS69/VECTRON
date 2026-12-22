import {
  detectTreeSitterLanguages,
  ensureGrammar,
  initTreeSitter,
  isTreeSitterConfigured,
} from '@vectron/parser-core/treesitter';

let initPromise: Promise<void> | null = null;

/**
 * Lazily loads the tree-sitter runtime and the grammars needed by this batch.
 * Nothing is fetched for archives without Java/Kotlin. After a failed load the
 * parser-core line parsers run as fallback and warnings are reported; the
 * failed load is not retried for every batch.
 */
export async function ensureTreeSitterForFiles(filePaths: string[]): Promise<void> {
  const need = detectTreeSitterLanguages(filePaths);
  if (!need.java && !need.kotlin) return;

  if (!isTreeSitterConfigured()) {
    if (!initPromise) {
      initPromise = (async () => {
        // Dynamic import: keeps the WASM URLs out of the main bundle path.
        const { treeSitterAssets } = await import('./treesitter-assets');
        await initTreeSitter(treeSitterAssets, need);
      })().catch(() => {
        // Load failure is recorded in parser-core; fallback parsers run.
      });
    }
    await initPromise;
    // Another batch may have needed the other language while this one loaded.
    if (isTreeSitterConfigured() && (need.java || need.kotlin)) {
      if (need.java) await ensureGrammar('java');
      if (need.kotlin) await ensureGrammar('kotlin');
    }
    return;
  }

  if (need.java) await ensureGrammar('java');
  if (need.kotlin) await ensureGrammar('kotlin');
}
