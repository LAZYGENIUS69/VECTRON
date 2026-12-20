import { describe, expect, it } from "vitest";
import { buildGraph, type SourceFile } from "../src/index.js";
import { createImportResolver } from "../src/graph-assemble.js";

function importEdges(files: SourceFile[]): string[] {
  const graph = buildGraph(files);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges
    .filter((e) => e.kind === "IMPORTS")
    .map((e) => `${byId.get(e.source)?.filePath} -> ${byId.get(e.target)?.filePath}`)
    .sort();
}

describe("resolveImport", () => {
  it("resolves a bare directory-index import to shared/index.js", () => {
    const edges = importEdges([
      { path: "shared/index.js", content: "export function x() { return 1; }\nexport default x;\n" },
      { path: "src/main.js", content: "import x from 'shared';\nexport function run() { return 1; }\n" },
    ]);
    expect(edges).toEqual(["src/main.js -> shared/index.js"]);
  });

  it("resolves a unique bare specifier by suffix", () => {
    const files: SourceFile[] = [
      { path: "src/util.ts", content: "export function x() { return 1; }\n" },
      { path: "src/main.ts", content: "import { x } from 'util';\nexport function run() { return x(); }\n" },
    ];
    expect(importEdges(files)).toEqual(["src/main.ts -> src/util.ts"]);
  });

  it("returns null for an ambiguous bare specifier with two matches", () => {
    const edges = importEdges([
      { path: "a/util.ts", content: "export function x() { return 1; }\n" },
      { path: "b/util.ts", content: "export function x() { return 2; }\n" },
      { path: "src/main.ts", content: "import { x } from 'util';\nexport function run() { return x(); }\n" },
    ]);
    expect(edges).toEqual([]);
  });

  it("memoizes repeated unresolved specifiers", () => {
    let reads = 0;
    const known = new Set(["src/a.ts", "src/b.ts", "src/util.ts"]);
    const counted = new Proxy(known, {
      get(target, prop, receiver) {
        if (prop === "has") {
          return (value: string) => {
            reads += 1;
            return target.has(value);
          };
        }
        if (prop === Symbol.iterator) {
          return () => {
            reads += 1;
            return target[Symbol.iterator]();
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Set<string>;

    const resolve = createImportResolver(counted);
    expect(resolve("src/a.ts", "missing-package")).toBeNull();
    const firstReads = reads;
    expect(firstReads).toBeGreaterThan(0);

    reads = 0;
    expect(resolve("src/a.ts", "missing-package")).toBeNull();
    expect(reads).toBe(0);
  });
});
