import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import {
  buildGraphWithReport,
  disposeTreeSitter,
  initTreeSitter,
  parseFile,
} from "../src/index.js";

function wasm(rel: string): string {
  return fileURLToPath(new URL(`../../../node_modules/${rel}`, import.meta.url));
}

beforeAll(async () => {
  // Good runtime, broken grammar paths: loading must fail without throwing.
  const ok = await initTreeSitter({
    treeSitterWasm: wasm("web-tree-sitter/web-tree-sitter.wasm"),
    javaGrammarWasm: wasm("tree-sitter-java/does-not-exist.wasm"),
    kotlinGrammarWasm: wasm("@tree-sitter-grammars/tree-sitter-kotlin/does-not-exist.wasm"),
  }, { java: true, kotlin: true });
  expect(ok).toBe(false);
});

afterAll(() => {
  disposeTreeSitter();
});

describe("Java/Kotlin fallback", () => {
  it("runs the line parser and reports a warning when the grammar cannot load", () => {
    const javaParsed = parseFile(
      "src/Fallback.java",
      `package p;
import com.ex.Util;
public class Fallback {
  public void run() {
    helper();
  }
}
`,
    );
    expect(javaParsed?.language).toBeUndefined();
    expect(javaParsed?.warnings?.some((w) => w.code === "tree_sitter_init_failed")).toBe(true);
    expect(javaParsed?.nodes.some((n) => n.name === "Fallback" && n.type === "java_class")).toBe(true);

    const ktParsed = parseFile(
      "src/Fallback.kt",
      `package p

class Fallback {
    fun run() {
        helper()
    }
}
`,
    );
    expect(ktParsed?.language).toBeUndefined();
    expect(ktParsed?.warnings?.some((w) => w.code === "tree_sitter_init_failed")).toBe(true);
    expect(ktParsed?.nodes.some((n) => n.name === "run" && n.type === "kotlin_fun")).toBe(true);

    const { graph, report } = buildGraphWithReport([
      {
        path: "src/Fallback.java",
        content: "package p;\npublic class Fallback { public void run() { helper(); } }\n",
      },
      {
        path: "src/Fallback.kt",
        content: "package p\nclass Fallback {\n    fun run() {\n        helper()\n    }\n}\n",
      },
    ]);
    expect(graph.nodes.some((n) => n.type === "file" && n.filePath === "src/Fallback.java")).toBe(true);
    expect(graph.nodes.some((n) => n.type === "file" && n.filePath === "src/Fallback.kt")).toBe(true);
    expect(report.warnings.filter((w) => w.code === "tree_sitter_init_failed").length).toBe(2);
  });
});
