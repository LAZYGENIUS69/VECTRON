import type { Language, Parser as WsParser } from "web-tree-sitter";

export type TreeSitterLanguageName = "java" | "kotlin";

export interface TreeSitterAssets {
  /** Path or URL of web-tree-sitter.wasm. */
  treeSitterWasm: string;
  /** Path or URL of tree-sitter-java.wasm. */
  javaGrammarWasm: string;
  /** Path or URL of tree-sitter-kotlin.wasm. */
  kotlinGrammarWasm: string;
}

let assets: TreeSitterAssets | null = null;
let runtimePromise: Promise<typeof import("web-tree-sitter")> | null = null;
let runtimeFailure: string | null = null;
let runtimeLoaded = false;
const grammarPromises = new Map<TreeSitterLanguageName, Promise<boolean>>();
const parsers = new Map<TreeSitterLanguageName, WsParser>();
const grammarFailures = new Map<TreeSitterLanguageName, string>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function grammarAsset(lang: TreeSitterLanguageName): string | null {
  if (!assets) return null;
  return lang === "java" ? assets.javaGrammarWasm : assets.kotlinGrammarWasm;
}

async function ensureRuntime(): Promise<typeof import("web-tree-sitter")> {
  if (!assets) throw new Error("tree-sitter WASM paths are not configured");
  if (!runtimePromise) {
    const runtimeWasm = assets.treeSitterWasm;
    runtimePromise = import("web-tree-sitter")
      .then(async (mod) => {
        // Node reads a filesystem path; browsers fetch the asset URL.
        await mod.Parser.init({ locateFile: () => runtimeWasm });
        runtimeLoaded = true;
        return mod;
      })
      .catch((error) => {
        runtimePromise = null;
        runtimeFailure = errorMessage(error);
        throw error;
      });
  }
  return runtimePromise;
}

/**
 * Configure the WASM locations and load the runtime (plus the requested
 * grammars). Call this only when the archive actually contains Java/Kotlin:
 * nothing is fetched until then. Resolves to false when loading failed; the
 * line-based parsers then run as fallback.
 */
export async function initTreeSitter(
  nextAssets: TreeSitterAssets,
  options: { java?: boolean; kotlin?: boolean } = {},
): Promise<boolean> {
  const sameAssets =
    assets !== null &&
    assets.treeSitterWasm === nextAssets.treeSitterWasm &&
    assets.javaGrammarWasm === nextAssets.javaGrammarWasm &&
    assets.kotlinGrammarWasm === nextAssets.kotlinGrammarWasm;
  if (!sameAssets) {
    for (const parser of parsers.values()) {
      try {
        parser.delete();
      } catch {
        // Already deleted.
      }
    }
    parsers.clear();
    grammarPromises.clear();
    grammarFailures.clear();
    runtimePromise = null;
    runtimeFailure = null;
    runtimeLoaded = false;
    assets = nextAssets;
  }
  const wantJava = options.java ?? true;
  const wantKotlin = options.kotlin ?? true;
  if (!runtimeLoaded) {
    // A runtime failure for the same asset paths is cached: do not retry
    // loading WASM on every batch (the line parsers are the fallback).
    if (sameAssets && runtimeFailure && !runtimePromise) return false;
    try {
      await ensureRuntime();
    } catch {
      return false;
    }
  }
  let ok = true;
  if (wantJava) ok = (await ensureGrammar("java")) && ok;
  if (wantKotlin) ok = (await ensureGrammar("kotlin")) && ok;
  return ok;
}

/** Loads the runtime and one grammar lazily; false when loading failed. */
export async function ensureGrammar(lang: TreeSitterLanguageName): Promise<boolean> {
  if (parsers.has(lang)) return true;
  if (grammarFailures.has(lang)) return false;
  const existing = grammarPromises.get(lang);
  if (existing) return existing;
  const promise = (async (): Promise<boolean> => {
    try {
      const wasm = grammarAsset(lang);
      if (!wasm) throw new Error(`No ${lang} grammar WASM path configured`);
      const runtime = await ensureRuntime();
      const language: Language = await runtime.Language.load(wasm);
      const parser = new runtime.Parser();
      parser.setLanguage(language);
      parsers.set(lang, parser);
      return true;
    } catch (error) {
      grammarFailures.set(lang, errorMessage(error));
      return false;
    }
  })();
  grammarPromises.set(lang, promise);
  return promise;
}

export function isTreeSitterConfigured(): boolean {
  return assets !== null;
}

export function getTreeSitterFailure(lang: TreeSitterLanguageName): string | undefined {
  if (grammarFailures.has(lang)) return grammarFailures.get(lang);
  if (runtimeFailure) return runtimeFailure;
  return undefined;
}

/** Synchronous access for parseFile. Null when the grammar is not loaded yet. */
export function getLoadedParser(lang: TreeSitterLanguageName): WsParser | null {
  return parsers.get(lang) ?? null;
}

/** Frees the loaded WASM parsers. Used by tests and worker teardown. */
export function disposeTreeSitter(): void {
  for (const parser of parsers.values()) {
    try {
      parser.delete();
    } catch {
      // Already deleted.
    }
  }
  parsers.clear();
  grammarPromises.clear();
  grammarFailures.clear();
  runtimePromise = null;
  runtimeFailure = null;
  runtimeLoaded = false;
  assets = null;
}

/** Scan a batch for language needs, before loading any WASM. */
export function detectTreeSitterLanguages(filePaths: string[]): { java: boolean; kotlin: boolean } {
  let java = false;
  let kotlin = false;
  for (const filePath of filePaths) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".java")) java = true;
    else if (lower.endsWith(".kt") || lower.endsWith(".kts")) kotlin = true;
    if (java && kotlin) break;
  }
  return { java, kotlin };
}
