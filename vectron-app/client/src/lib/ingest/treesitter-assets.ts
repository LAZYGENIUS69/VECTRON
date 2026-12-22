import treeSitterWasm from 'web-tree-sitter/web-tree-sitter.wasm?url';
import javaGrammarWasm from 'tree-sitter-java/tree-sitter-java.wasm?url';
import kotlinGrammarWasm from '@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm?url';
import type { TreeSitterAssets } from '@vectron/parser-core/treesitter';

/**
 * WASM asset URLs emitted by Vite. Import this module lazily (dynamic
 * import) so the URLs are only resolved when an archive contains Java or
 * Kotlin files.
 */
export const treeSitterAssets: TreeSitterAssets = {
  treeSitterWasm,
  javaGrammarWasm,
  kotlinGrammarWasm,
};
