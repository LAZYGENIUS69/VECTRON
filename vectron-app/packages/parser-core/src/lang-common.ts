import type { ParsedFieldInfo, ParsedFile } from "./types.js";

/** Empty ParsedFile for the Java/Kotlin tree-sitter parsers. */
export function createEmptyLangParsedFile(
  filePath: string,
  language: "java" | "kotlin",
): ParsedFile {
  return {
    filePath,
    fileNodeType: "file",
    nodes: [],
    imports: [],
    callees: [],
    importBindings: [],
    topLevelCallees: [],
    hasPerCallerCallees: true,
    parsed: true,
    language,
    importDetails: [],
    types: [],
    topLevelFunctions: [],
    topLevelFields: [],
    typeAliases: [],
    calls: [],
    warnings: [],
  };
}

/**
 * Normalizes a raw type node text to a base type name:
 * "final @NonNull List<User>[]" -> "List"; "kotlin.String?" -> "kotlin.String".
 * Returns "" for unknown/function types.
 */
export function normalizeTypeText(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  if (!text) return undefined;
  // Strip annotations (@Foo, @Foo(...)) at the start and in place.
  text = text.replace(/@[A-Za-z_][\w.]*(\s*\([^)]*\))?/g, " ").trim();
  // Strip leading modifiers that can appear in type nodes.
  text = text.replace(/^(?:(?:final|volatile|transient|public|private|protected|static|readonly|vararg|noinline|crossinline|suspend|lateinit|const|out|in)\s+)+/i, "").trim();
  // Function type such as "(Foo) -> Bar" or "suspend (Foo) -> Bar": unknown base.
  if (text.includes("->")) return undefined;
  // Remove generic arguments with balanced angle brackets.
  let out = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "<") {
      depth += 1;
      continue;
    }
    if (ch === ">") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0) out += ch;
  }
  text = out.trim();
  // Remove array brackets, nullability markers, varargs, whitespace.
  text = text.replace(/\[\s*\]/g, "").replace(/[?!]/g, "").replace(/\.\.\./g, "").trim();
  text = text.replace(/\s+/g, " ");
  if (!text) return undefined;
  // If a space survived (e.g. "String []"), take the first token.
  const first = text.split(" ")[0];
  if (!first || first === "void" || first === "var" || first === "*") return first || undefined;
  // Keep dotted qualified names; reject obvious non-type tokens.
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(first)) return undefined;
  return first;
}

export function simpleTypeName(typeText: string | undefined): string | undefined {
  if (!typeText) return undefined;
  const dot = typeText.lastIndexOf(".");
  return dot === -1 ? typeText : typeText.slice(dot + 1);
}

/** Primitive / built-in names that never resolve to a project node. */
export const BUILTIN_TYPES = new Set([
  "void", "boolean", "byte", "short", "int", "long", "float", "double", "char", "var",
  "Boolean", "Byte", "Short", "Integer", "Long", "Float", "Double", "Character",
  "String", "CharSequence", "Object", "Number", "Unit", "Any", "Nothing",
  "List", "MutableList", "ArrayList", "LinkedList", "Set", "MutableSet", "HashSet",
  "Map", "MutableMap", "HashMap", "LinkedHashMap", "Collection", "Iterable", "Sequence",
  "Array", "IntArray", "LongArray", "BooleanArray", "ByteArray", "Optional",
  "Exception", "RuntimeException", "Throwable", "Error", "IllegalArgumentException",
]);

/**
 * Lexical type environment: a stack of scopes mapping a variable name to a
 * declared/inferred type text. `null` means the name is declared but its type
 * is unknown (it still shadows outer names).
 */
export class TypeEnv {
  private scopes: Map<string, string | null>[] = [];

  constructor(fields: ParsedFieldInfo[] = []) {
    this.pushScope();
    for (const field of fields) this.declare(field.name, field.type);
  }

  pushScope(): void {
    this.scopes.push(new Map());
  }

  popScope(): void {
    if (this.scopes.length > 1) this.scopes.pop();
  }

  declare(name: string, type?: string): void {
    if (!name) return;
    const current = this.scopes[this.scopes.length - 1];
    current.set(name, type ? type : null);
  }

  /** undefined = not declared; null = declared with unknown type. */
  lookup(name: string): string | null | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i -= 1) {
      if (this.scopes[i].has(name)) return this.scopes[i].get(name) ?? null;
    }
    return undefined;
  }

  cloneBase(): TypeEnv {
    return this;
  }
}

export function isLikelyTypeName(name: string): boolean {
  return /^[A-Z][A-Za-z0-9_$]*$/.test(name) || name.includes(".");
}
