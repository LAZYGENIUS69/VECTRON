import * as babelParser from "@babel/parser";
import traverseImport from "@babel/traverse";
import * as t from "@babel/types";

// @babel/traverse is CommonJS with a `default` export. Under Node ESM a
// default import gives module.exports, so unwrap it once here. Bundlers and
// the CJS build resolve the function directly and keep it as is.
const traverse: typeof traverseImport =
  (traverseImport as unknown as { default?: typeof traverseImport }).default ?? traverseImport;
import { utf8ByteLength } from "./classify.js";
import { parseJavaWithTreeSitter } from "./java-ts.js";
import { parseKotlinWithTreeSitter } from "./kotlin-ts.js";
import { basename, extname, normalizeRepoPath } from "./path.js";
import { getLoadedParser, getTreeSitterFailure } from "./treesitter.js";
import type {
  ImportBinding,
  ParsedFile,
  ParsedFileNodeType,
  ParsedNode,
} from "./types.js";

export type {
  ImportBinding,
  ParsedFile,
  ParsedFileNodeType,
  ParsedNode,
  ParsedNodeEdgeKind,
  ParsedNodeType,
} from "./types.js";

export const DEFAULT_MAX_PARSE_BYTES = 2 * 1024 * 1024;
export const TOO_LARGE_FOR_AST_REASON = "too_large_for_ast";

export interface ParseOptions {
  /** Files bigger than this (UTF-8 bytes) get the import-only fallback. */
  maxParseBytes?: number;
}

/** Read VECTRON_MAX_PARSE_BYTES without importing Node APIs. */
export function resolveMaxParseBytes(): number {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const raw = env?.VECTRON_MAX_PARSE_BYTES;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PARSE_BYTES;
}

const MAX_CONTENT_BYTES = 500 * 1024;
const PYTHON_CALL_IGNORE = new Set([
  "and",
  "class",
  "def",
  "elif",
  "except",
  "False",
  "for",
  "from",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "None",
  "not",
  "or",
  "print",
  "raise",
  "return",
  "True",
  "while",
  "with",
  "yield",
]);

function createEmptyParsedFile(filePath: string, fileNodeType: ParsedFileNodeType = "file"): ParsedFile {
  return {
    filePath,
    fileNodeType,
    nodes: [],
    imports: [],
    callees: [],
    importBindings: [],
    topLevelCallees: [],
    hasPerCallerCallees: false,
    parsed: true,
  };
}

function addUnique(items: string[], seen: Set<string>, value: string) {
  const trimmed = value.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  items.push(trimmed);
}

function parseJavaScriptLikeFile(filePath: string, content: string): ParsedFile | null {
  try {
    const ast = babelParser.parse(content, {
      sourceType: "module",
      plugins: [
        "typescript",
        "jsx",
        "decorators-legacy",
        "dynamicImport",
        "optionalChaining",
        "nullishCoalescingOperator",
      ],
      errorRecovery: true,
    });

    const parsed = createEmptyParsedFile(filePath);
    parsed.hasPerCallerCallees = true;
    const seenNodes = new Set<string>();
    const seenImports = new Set<string>();
    const seenCallees = new Set<string>();
    const seenTopLevelCallees = new Set<string>();
    // caller name -> callees invoked inside that caller only
    const calleesByCaller = new Map<string, { list: string[]; seen: Set<string> }>();

    const addNode = (node: ParsedNode) => {
      const key = `${node.type}:${node.name}`;
      if (seenNodes.has(key)) return;
      seenNodes.add(key);
      parsed.nodes.push(node);
    };

    const recordCall = (caller: string | null, callee: string) => {
      addUnique(parsed.callees, seenCallees, callee);
      if (!caller) {
        addUnique(parsed.topLevelCallees, seenTopLevelCallees, callee);
        return;
      }
      let entry = calleesByCaller.get(caller);
      if (!entry) {
        entry = { list: [], seen: new Set<string>() };
        calleesByCaller.set(caller, entry);
      }
      addUnique(entry.list, entry.seen, callee);
    };

    traverse(ast as Parameters<typeof traverse>[0], {
      ImportDeclaration({ node }) {
        const src = node.source.value;
        addNode({
          name: src,
          type: "import",
          edgeKind: "DEFINES",
          startLine: node.loc?.start.line,
          endLine: node.loc?.end.line,
        });
        addUnique(parsed.imports, seenImports, src);
        for (const spec of node.specifiers) {
          const imported = t.isImportSpecifier(spec)
            ? t.isIdentifier(spec.imported)
              ? spec.imported.name
              : spec.imported.value
            : t.isImportDefaultSpecifier(spec)
              ? "default"
              : "*";
          parsed.importBindings.push({ local: spec.local.name, imported, source: src });
        }
      },

      FunctionDeclaration({ node }) {
        const name = node.id?.name;
        if (!name) return;
        addNode({
          name,
          type: "function",
          edgeKind: "DEFINES",
          startLine: node.loc?.start.line,
          endLine: node.loc?.end.line,
        });
      },

      VariableDeclarator({ node }) {
        if (
          t.isIdentifier(node.id) &&
          (t.isArrowFunctionExpression(node.init) || t.isFunctionExpression(node.init))
        ) {
          addNode({
            name: node.id.name,
            type: "function",
            edgeKind: "DEFINES",
            startLine: node.loc?.start.line,
            endLine: node.init.loc?.end.line || node.loc?.end.line,
          });
        }
      },

      ClassDeclaration({ node }) {
        const name = node.id?.name;
        if (!name) return;
        addNode({
          name,
          type: "class",
          edgeKind: "DEFINES",
          startLine: node.loc?.start.line,
          endLine: node.loc?.end.line,
        });
      },

      ClassMethod({ node }) {
        if (!t.isIdentifier(node.key)) return;
        addNode({
          name: node.key.name,
          type: "method",
          edgeKind: "DEFINES",
          startLine: node.loc?.start.line,
          endLine: node.loc?.end.line,
        });
      },

      CallExpression(path) {
        const { node } = path;
        let name: string | null = null;
        if (t.isIdentifier(node.callee)) {
          name = node.callee.name;
        } else if (t.isMemberExpression(node.callee) && t.isIdentifier(node.callee.property)) {
          name = node.callee.property.name;
        }
        if (!name) return;

        // Attribute the call to the innermost enclosing named function,
        // method, or variable-assigned arrow/function expression. Calls in
        // anonymous callbacks belong to the named function containing them;
        // calls outside any function are top-level.
        let caller: string | null = null;
        let current: typeof path.parentPath | null = path.parentPath;
        while (current) {
          const n = current.node;
          if (t.isFunctionDeclaration(n) && n.id) {
            caller = n.id.name;
            break;
          }
          if (
            (t.isClassMethod(n) || t.isObjectMethod(n)) &&
            t.isIdentifier(n.key)
          ) {
            caller = n.key.name;
            break;
          }
          if (
            (t.isArrowFunctionExpression(n) || t.isFunctionExpression(n)) &&
            current.parentPath &&
            t.isVariableDeclarator(current.parentPath.node) &&
            t.isIdentifier(current.parentPath.node.id)
          ) {
            caller = current.parentPath.node.id.name;
            break;
          }
          if (t.isFunctionExpression(n) && n.id) {
            caller = n.id.name;
            break;
          }
          current = current.parentPath;
        }
        recordCall(caller, name);
      },
    });

    for (const node of parsed.nodes) {
      const entry = calleesByCaller.get(node.name);
      if (entry && node.type !== "import") node.callees = entry.list;
    }

    return parsed;
  } catch {
    return null;
  }
}

function parsePythonFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  parsed.hasPerCallerCallees = true;
  const seenNodes = new Set<string>();
  const seenImports = new Set<string>();
  const seenCallees = new Set<string>();
  const seenTopLevelCallees = new Set<string>();
  const calleesByCaller = new Map<string, { list: string[]; seen: Set<string> }>();
  // Stack of enclosing defs, innermost last, keyed by indentation.
  const defStack: { name: string; indent: number }[] = [];
  const lines = content.split(/\r?\n/);

  const addNode = (node: ParsedNode) => {
    const key = `${node.type}:${node.name}`;
    if (seenNodes.has(key)) return;
    seenNodes.add(key);
    parsed.nodes.push(node);
  };

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;

    const importMatch = trimmed.match(/^import\s+(.+)$/);
    if (importMatch) {
      importMatch[1]
        .split(",")
        .map((part) => part.trim().split(/\s+as\s+/i)[0]?.trim())
        .filter(Boolean)
        .forEach((moduleName) => {
          addNode({
            name: moduleName,
            type: "import",
            edgeKind: "DEFINES",
            startLine: lineNumber,
            endLine: lineNumber,
          });
          addUnique(parsed.imports, seenImports, moduleName);
        });
    }

    const fromImportMatch = trimmed.match(/^from\s+([.\w]+)\s+import\s+(.+)$/);
    if (fromImportMatch) {
      addNode({
        name: fromImportMatch[1],
        type: "import",
        edgeKind: "DEFINES",
        startLine: lineNumber,
        endLine: lineNumber,
      });
      addUnique(parsed.imports, seenImports, fromImportMatch[1]);
      fromImportMatch[2]
        .replace(/[()]/g, "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .forEach((part) => {
          const [imported, local] = part.split(/\s+as\s+/i).map((x) => x.trim());
          if (imported && imported !== "*") {
            parsed.importBindings.push({
              local: local || imported,
              imported,
              source: fromImportMatch[1],
            });
          }
        });
    }

    const indent = line.length - line.trimStart().length;
    while (defStack.length && indent <= defStack[defStack.length - 1].indent) {
      defStack.pop();
    }

    const functionMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    if (functionMatch) {
      addNode({
        name: functionMatch[1],
        type: "python_function",
        edgeKind: "DEFINES",
        startLine: lineNumber,
        endLine: lineNumber,
      });
      defStack.push({ name: functionMatch[1], indent });
    }

    const classMatch = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (classMatch) {
      addNode({
        name: classMatch[1],
        type: "python_class",
        edgeKind: "DEFINES",
        startLine: lineNumber,
        endLine: lineNumber,
      });
    }

    if (/^(def|class|from|import)\b/.test(trimmed)) return;

    const callPattern = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    for (const match of trimmed.matchAll(callPattern)) {
      const callee = match[1];
      if (PYTHON_CALL_IGNORE.has(callee)) continue;
      addUnique(parsed.callees, seenCallees, callee);
      const caller = defStack.length ? defStack[defStack.length - 1].name : null;
      if (!caller) {
        addUnique(parsed.topLevelCallees, seenTopLevelCallees, callee);
      } else {
        let entry = calleesByCaller.get(caller);
        if (!entry) {
          entry = { list: [], seen: new Set<string>() };
          calleesByCaller.set(caller, entry);
        }
        addUnique(entry.list, entry.seen, callee);
      }
    }
  });

  for (const node of parsed.nodes) {
    const entry = calleesByCaller.get(node.name);
    if (entry && node.type !== "import") node.callees = entry.list;
  }

  return parsed;
}

function parseJsonFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);

  try {
    const value = JSON.parse(content) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return parsed;
    }

    Object.keys(value).forEach((key) => {
      parsed.nodes.push({
        name: key,
        type: "config",
        edgeKind: "CONTAINS",
      });
    });
  } catch {
    return parsed;
  }

  return parsed;
}

function parseYamlFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  const seenKeys = new Set<string>();

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) continue;

    const keyMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:/);
    if (!keyMatch) continue;
    seenKeys.add(keyMatch[1]);
  }

  seenKeys.forEach((key) => {
    parsed.nodes.push({
      name: key,
      type: "config",
      edgeKind: "CONTAINS",
    });
  });

  return parsed;
}

function parseMarkdownFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath, "doc");
  const seenHeadings = new Set<string>();

  content.split(/\r?\n/).forEach((line, index) => {
    const headingMatch = line.match(/^(#{1,2})\s+(.+?)\s*$/);
    if (!headingMatch) return;

    const heading = headingMatch[2].trim();
    if (!heading || seenHeadings.has(heading)) return;
    seenHeadings.add(heading);
    parsed.nodes.push({
      name: heading,
      type: "doc",
      edgeKind: "DOCUMENTS",
      startLine: index + 1,
      endLine: index + 1,
    });
  });

  return parsed;
}

// ─── Java Parser ─────────────────────────────────────────────────────────────

const JAVA_CALL_IGNORE = new Set([
  "if", "else", "for", "while", "switch", "catch", "return", "new",
  "throw", "instanceof", "extends", "implements", "super", "this",
  "void", "int", "long", "boolean", "String", "List", "Map", "Set",
  "Object", "null", "true", "false",
]);

function parseJavaFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  const seenNodes = new Set<string>();
  const seenImports = new Set<string>();
  const seenCallees = new Set<string>();
  const lines = content.split(/\r?\n/);

  const addNode = (node: ParsedNode) => {
    const key = `${node.type}:${node.name}`;
    if (seenNodes.has(key)) return;
    seenNodes.add(key);
    parsed.nodes.push(node);
  };

  // Annotation patterns (Android components)
  const androidAnnotations = new Set([
    "Activity", "Fragment", "Service", "BroadcastReceiver",
    "ContentProvider", "ViewModel", "Repository",
  ]);

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) return;

    // package declaration
    const packageMatch = trimmed.match(/^package\s+([\w.]+)\s*;/);
    if (packageMatch) {
      addNode({ name: packageMatch[1], type: "import", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // import statements
    const importMatch = trimmed.match(/^import\s+(?:static\s+)?([\w.*]+)\s*;/);
    if (importMatch) {
      const imp = importMatch[1];
      addNode({ name: imp, type: "import", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      addUnique(parsed.imports, seenImports, imp.replace(/\.\*/,""));
      return;
    }

    // class declarations (including abstract, final, static inner)
    const classMatch = trimmed.match(
      /(?:public|private|protected|static|abstract|final)?\s*(?:public|private|protected|static|abstract|final)?\s*class\s+([A-Z][\w]*)(?:\s+extends\s+([\w.]+))?(?:\s+implements\s+([\w.,\s]+))?/
    );
    if (classMatch) {
      addNode({ name: classMatch[1], type: "java_class", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      // imports: extends target
      if (classMatch[2]) addUnique(parsed.imports, seenImports, classMatch[2]);
      // imports: implements targets
      if (classMatch[3]) {
        classMatch[3].split(",").map(s => s.trim()).filter(Boolean).forEach(iface => {
          addUnique(parsed.imports, seenImports, iface);
        });
      }
      return;
    }

    // interface declarations
    const ifaceMatch = trimmed.match(/(?:public|private|protected)?\s*interface\s+([A-Z][\w]*)/);
    if (ifaceMatch) {
      addNode({ name: ifaceMatch[1], type: "java_interface", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // enum declarations
    const enumMatch = trimmed.match(/(?:public|private|protected)?\s*enum\s+([A-Z][\w]*)/);
    if (enumMatch) {
      addNode({ name: enumMatch[1], type: "java_enum", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // method declarations (heuristic: return-type methodName()
    const methodMatch = trimmed.match(
      /(?:public|private|protected|static|final|synchronized|native|abstract)?\s+(?:public|private|protected|static|final|synchronized)?\s*(?:@Override\s+)?(?:void|[A-Za-z_$][\w<>\[\],\s.]*?)\s+([a-z][\w]*)\s*\(/
    );
    if (methodMatch && !trimmed.includes("//")) {
      const name = methodMatch[1];
      // skip keywords and constructor-like (uppercase)
      if (!JAVA_CALL_IGNORE.has(name) && /^[a-z]/.test(name)) {
        addNode({ name, type: "java_method", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      }
    }

    // Android annotations (@Override, @Inject etc already handled, check for component patterns)
    const annotationMatch = trimmed.match(/@([A-Z][\w]*)/);
    if (annotationMatch && androidAnnotations.has(annotationMatch[1])) {
      addNode({ name: annotationMatch[1], type: "android_component", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
    }

    // call expressions: SomeThing.method()
    if (!trimmed.startsWith("import") && !trimmed.startsWith("package")) {
      const callPattern = /\b([a-z][\w]*)\s*\(/g;
      for (const match of trimmed.matchAll(callPattern)) {
        if (!JAVA_CALL_IGNORE.has(match[1])) {
          addUnique(parsed.callees, seenCallees, match[1]);
        }
      }
    }
  });

  return parsed;
}

// ─── Kotlin Parser ────────────────────────────────────────────────────────────

const KOTLIN_CALL_IGNORE = new Set([
  "if", "else", "for", "while", "when", "try", "catch", "return",
  "val", "var", "fun", "class", "object", "interface", "data",
  "override", "private", "public", "protected", "internal", "companion",
  "null", "true", "false", "it", "this", "super", "by", "in", "is", "as",
]);

function parseKotlinFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  const seenNodes = new Set<string>();
  const seenImports = new Set<string>();
  const seenCallees = new Set<string>();
  const lines = content.split(/\r?\n/);

  const addNode = (node: ParsedNode) => {
    const key = `${node.type}:${node.name}`;
    if (seenNodes.has(key)) return;
    seenNodes.add(key);
    parsed.nodes.push(node);
  };

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) return;

    // package
    const packageMatch = trimmed.match(/^package\s+([\w.]+)/);
    if (packageMatch) {
      addNode({ name: packageMatch[1], type: "import", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // import
    const importMatch = trimmed.match(/^import\s+([\w.*]+)/);
    if (importMatch) {
      const imp = importMatch[1];
      addNode({ name: imp, type: "import", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      addUnique(parsed.imports, seenImports, imp.replace(/\.\*/, ""));
      return;
    }

    // class / data class / sealed class / abstract class
    const classMatch = trimmed.match(/(?:data|sealed|abstract|open|inner)?\s*class\s+([A-Z][\w]*)/);
    if (classMatch) {
      addNode({ name: classMatch[1], type: "kotlin_class", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // interface
    const ifaceMatch = trimmed.match(/interface\s+([A-Z][\w]*)/);
    if (ifaceMatch) {
      addNode({ name: ifaceMatch[1], type: "java_interface", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // object / companion object
    const objectMatch = trimmed.match(/(?:companion\s+)?object\s+([A-Z][\w]*)/);
    if (objectMatch) {
      addNode({ name: objectMatch[1], type: "kotlin_object", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // enum class
    const enumMatch = trimmed.match(/enum\s+class\s+([A-Z][\w]*)/);
    if (enumMatch) {
      addNode({ name: enumMatch[1], type: "java_enum", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
      return;
    }

    // fun declarations (named functions only — not lambdas)
    const funMatch = trimmed.match(/^(?:override\s+|private\s+|public\s+|protected\s+|internal\s+|suspend\s+|inline\s+|open\s+)*fun\s+([a-z][\w]*)\s*[(<]/);
    if (funMatch) {
      addNode({ name: funMatch[1], type: "kotlin_fun", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
    }

    // call expressions
    if (!trimmed.startsWith("import") && !trimmed.startsWith("package")) {
      const callPattern = /\b([a-z][\w]*)\s*\(/g;
      for (const match of trimmed.matchAll(callPattern)) {
        if (!KOTLIN_CALL_IGNORE.has(match[1])) {
          addUnique(parsed.callees, seenCallees, match[1]);
        }
      }
    }
  });

  return parsed;
}

// ─── Android XML Parser ───────────────────────────────────────────────────────

function parseAndroidXmlFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  const seen = new Set<string>();

  // Android component tags
  const componentTagRe = /<(activity|service|receiver|provider|fragment|include|merge|navigation|action|argument)\b/gi;
  for (const match of content.matchAll(componentTagRe)) {
    const tag = match[1].toLowerCase();
    if (!seen.has(tag)) {
      seen.add(tag);
      parsed.nodes.push({ name: tag, type: "android_component", edgeKind: "DEFINES" });
    }
  }

  // android:name attribute values (fully qualified class references)
  const nameAttrRe = /android:name="([\w.]+)"/g;
  for (const match of content.matchAll(nameAttrRe)) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      parsed.nodes.push({ name, type: "android_component", edgeKind: "DEFINES" });
      // treat as import reference
      addUnique(parsed.imports, new Set(parsed.imports), name);
    }
  }

  // tools:context
  const contextRe = /tools:context="([\w.]+)"/g;
  for (const match of content.matchAll(contextRe)) {
    const name = match[1].replace(/^\./,"");
    if (!seen.has(name)) {
      seen.add(name);
      parsed.nodes.push({ name, type: "android_component", edgeKind: "DEFINES" });
    }
  }

  // strings.xml / values: extract resource names
  const resourceRe = /<(?:string|color|dimen|style|attr|declare-styleable)\s+name="([\w.]+)"/g;
  for (const match of content.matchAll(resourceRe)) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      parsed.nodes.push({ name, type: "config", edgeKind: "CONTAINS" });
    }
  }

  return parsed;
}

// ─── Gradle Parser ────────────────────────────────────────────────────────────

function parseGradleFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//")) return;
    const lineNumber = index + 1;

    // dependencies: implementation, api, testImplementation etc.
    const depMatch = trimmed.match(/(?:implementation|api|testImplementation|androidTestImplementation|compileOnly|runtimeOnly|kapt|annotationProcessor)\s+['"]([\w.:+-]+)['"]/);
    if (depMatch) {
      const dep = depMatch[1];
      if (!seen.has(dep)) {
        seen.add(dep);
        parsed.nodes.push({ name: dep, type: "import", edgeKind: "DEFINES", startLine: lineNumber, endLine: lineNumber });
        addUnique(parsed.imports, new Set(parsed.imports), dep.split(":")[0]);
      }
      return;
    }

    // plugins
    const pluginMatch = trimmed.match(/(?:id|apply plugin)\s+['"]([\w.-]+)['"]/);
    if (pluginMatch && !seen.has(pluginMatch[1])) {
      seen.add(pluginMatch[1]);
      parsed.nodes.push({ name: pluginMatch[1], type: "config", edgeKind: "CONTAINS", startLine: lineNumber, endLine: lineNumber });
    }
  });

  return parsed;
}

// ─── ProGuard / R8 Parser ─────────────────────────────────────────────────────

function parseProguardFile(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath);
  const seen = new Set<string>();

  const keepRe = /-keep(?:classmembers|classeswithmembers)?\s+(?:public\s+)?(?:class|interface)\s+([\w.*]+)/g;
  for (const match of content.matchAll(keepRe)) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      parsed.nodes.push({ name, type: "config", edgeKind: "CONTAINS" });
    }
  }

  return parsed;
}

// ─── Main dispatch ────────────────────────────────────────────────────────────

const JS_LIKE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"]);

// Line-bounded on purpose: unbounded [^'"]* scans made 2 MB+ files
// quadratic when an export had no from-clause.
const IMPORT_ONLY_PATTERNS = [
  /\bimport\s+(?:[^'"\n;]*?\s+from\s+)?["']([^"'\n]+)["']/g,
  /\bexport\s+[^'"\n;]*?\s+from\s+["']([^"'\n]+)["']/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
];

/**
 * Import-only scan for files too large to AST-parse. The file stays in the
 * graph (imports + IMPORTS edges) and is reported as parsed:false.
 */
export function scanImportsOnly(filePath: string, content: string): ParsedFile {
  const parsed = createEmptyParsedFile(filePath, filePath.toLowerCase().endsWith(".md") ? "doc" : "file");
  parsed.parsed = false;
  parsed.reason = TOO_LARGE_FOR_AST_REASON;
  const seenImports = new Set<string>();
  const seenBindings = new Set<string>();

  for (const pattern of IMPORT_ONLY_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      addUnique(parsed.imports, seenImports, match[1]);
    }
  }

  // Java / Kotlin imports (the file is too large for a full parse).
  const lowerPath = filePath.toLowerCase();
  if (lowerPath.endsWith(".java") || lowerPath.endsWith(".kt") || lowerPath.endsWith(".kts")) {
    const langImport = /^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.$]+?)(\.\*)?[ \t]*;?[ \t]*\r?$/gm;
    let langMatch: RegExpExecArray | null;
    while ((langMatch = langImport.exec(content)) !== null) {
      addUnique(parsed.imports, seenImports, langMatch[1]);
    }
  }

  // Best-effort bindings for `import { a as b } from "x"`.
  const namedImport = /\bimport\s*\{([^}\n]*)\}\s*from\s+["']([^"'\n]+)["']/g;
  let named: RegExpExecArray | null;
  while ((named = namedImport.exec(content)) !== null) {
    for (const part of named[1].split(",")) {
      const trimmedPart = part.trim();
      if (!trimmedPart) continue;
      const [importedRaw, localRaw] = trimmedPart.split(/\s+as\s+/);
      const imported = importedRaw.replace(/^type\s+/, "").trim();
      const local = (localRaw ?? imported).trim();
      if (!imported || !local) continue;
      const key = `${local}\0${imported}\0${named[2]}`;
      if (seenBindings.has(key)) continue;
      seenBindings.add(key);
      parsed.importBindings.push({ local, imported, source: named[2] });
    }
  }

  return parsed;
}

function isOverAstThreshold(content: string, maxParseBytes: number): boolean {
  // UTF-8 bytes are never fewer than UTF-16 code units.
  if (content.length > maxParseBytes) return true;
  return utf8ByteLength(content) > maxParseBytes;
}

/**
 * Java/Kotlin dispatch: use tree-sitter when its grammar is loaded in this
 * worker; otherwise (or when parsing throws) run the old line parser and keep
 * a visible warning on the file.
 */
function parseLangWithTreeSitterOrFallback(
  filePath: string,
  content: string,
  language: "java" | "kotlin",
): ParsedFile {
  const lineParser = language === "java" ? parseJavaFile : parseKotlinFile;
  const parser = getLoadedParser(language);
  if (!parser) {
    const parsed = lineParser(filePath, content);
    const failure = getTreeSitterFailure(language);
    parsed.warnings = [
      ...(parsed.warnings ?? []),
      failure
        ? {
            code: "tree_sitter_init_failed",
            message: `${language} grammar failed to load (${failure}); line parser used`,
          }
        : {
            code: "tree_sitter_unavailable",
            message: `${language} grammar is not loaded; line parser used`,
          },
    ];
    return parsed;
  }
  try {
    const parsed =
      language === "java"
        ? parseJavaWithTreeSitter(filePath, content, parser)
        : parseKotlinWithTreeSitter(filePath, content, parser);
    if (parsed.parsed) return parsed;
    const line = lineParser(filePath, content);
    line.warnings = [
      ...(parsed.warnings ?? []),
      { code: "tree_sitter_parse_failed", message: `${language} parse failed; line parser used` },
    ];
    return line;
  } catch (error) {
    const line = lineParser(filePath, content);
    line.warnings = [
      ...(line.warnings ?? []),
      {
        code: "tree_sitter_parse_failed",
        message: `${language} parse failed (${error instanceof Error ? error.message : String(error)}); line parser used`,
      },
    ];
    return line;
  }
}

export function parseFile(
  filePath: string,
  content: string,
  options: ParseOptions = {},
): ParsedFile | null {
  const normalizedPath = normalizeRepoPath(filePath);
  const ext = extname(normalizedPath);
  const base = basename(normalizedPath).toLowerCase();
  const maxParseBytes = options.maxParseBytes ?? resolveMaxParseBytes();

  if (JS_LIKE_EXTENSIONS.has(ext) && isOverAstThreshold(content, maxParseBytes)) {
    return scanImportsOnly(normalizedPath, content);
  }

  try {
    // JavaScript / TypeScript
    if (JS_LIKE_EXTENSIONS.has(ext)) {
      return parseJavaScriptLikeFile(normalizedPath, content);
    }

    // Python
    if (ext === ".py") {
      return parsePythonFile(normalizedPath, content);
    }

    // Java
    if (ext === ".java") {
      if (isOverAstThreshold(content, maxParseBytes)) return scanImportsOnly(normalizedPath, content);
      return parseLangWithTreeSitterOrFallback(normalizedPath, content, "java");
    }

    // Kotlin
    if (ext === ".kt" || ext === ".kts") {
      if (isOverAstThreshold(content, maxParseBytes)) return scanImportsOnly(normalizedPath, content);
      return parseLangWithTreeSitterOrFallback(normalizedPath, content, "kotlin");
    }

    // Android XML (layouts, manifests, resources, navigation)
    if (ext === ".xml") {
      return parseAndroidXmlFile(normalizedPath, content);
    }

    // Gradle build files
    if (ext === ".gradle" || base === "build.gradle" || base === "settings.gradle" || base === "build.gradle.kts") {
      return parseGradleFile(normalizedPath, content);
    }

    // ProGuard / R8 rules
    if (ext === ".pro" || base === "proguard-rules.pro") {
      return parseProguardFile(normalizedPath, content);
    }

    // JSON (package.json, gradle.properties etc.)
    if (ext === ".json") {
      return parseJsonFile(normalizedPath, content);
    }

    // YAML
    if (ext === ".yaml" || ext === ".yml") {
      return parseYamlFile(normalizedPath, content);
    }

    // Markdown docs
    if (ext === ".md") {
      return parseMarkdownFile(normalizedPath, content);
    }

    // .properties files (gradle.properties, local.properties)
    if (ext === ".properties") {
      return parseYamlFile(normalizedPath, content); // key: value format compatible
    }

    return null;
  } catch {
    return createEmptyParsedFile(normalizedPath, ext === ".md" ? "doc" : "file");
  }
}
