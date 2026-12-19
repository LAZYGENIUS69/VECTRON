import { describe, expect, it } from "vitest";
import { buildGraph, buildGraphWithReport, type GraphData, type SourceFile } from "../src/index.js";

function callEdges(files: SourceFile[]): string[] {
  const graph = buildGraph(files);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges
    .filter((e) => e.kind === "CALLS")
    .map((e) => {
      const s = byId.get(e.source)!;
      const t = byId.get(e.target)!;
      return `${s.label} (${s.filePath}) -> ${t.label} (${t.filePath})`;
    })
    .sort();
}

function edgeList(graph: GraphData, kind: string): string[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges
    .filter((e) => e.kind === kind)
    .map((e) => `${byId.get(e.source)?.label} (${byId.get(e.source)?.filePath}) -> ${byId.get(e.target)?.label} (${byId.get(e.target)?.filePath})`)
    .sort();
}

describe("golden graphs: CALLS edge resolution", () => {
  it("attributes calls per function and resolves by import scope", () => {
    // Regression test for the Dec 5 reproduction: this used to produce
    // 7 CALLS edges; the correct answer is 2.
    const edges = callEdges([
      {
        path: "src/payments.ts",
        content: `
export function handleRequest() { return "payments"; }
export function processPayment() { return handleRequest(); }
`,
      },
      {
        path: "src/auth.ts",
        content: `
export function handleRequest() { return "auth"; }
`,
      },
      {
        path: "src/checkout.ts",
        content: `
import { handleRequest } from "./payments";
export function checkout() { return handleRequest(); }
export function helper() { return 1; }
`,
      },
    ]);

    expect(edges).toEqual([
      "checkout (src/checkout.ts) -> handleRequest (src/payments.ts)",
      "processPayment (src/payments.ts) -> handleRequest (src/payments.ts)",
    ]);
  });

  it("resolves aliased imports to the imported name in the source file", () => {
    const edges = callEdges([
      {
        path: "src/payments.ts",
        content: `export function handleRequest() { return "payments"; }`,
      },
      {
        path: "src/auth.ts",
        content: `export function handleRequest() { return "auth"; }`,
      },
      {
        path: "src/checkout.ts",
        content: `
import { handleRequest as pay } from "./payments";
export function checkout() { return pay(); }
`,
      },
    ]);

    expect(edges).toEqual([
      "checkout (src/checkout.ts) -> handleRequest (src/payments.ts)",
    ]);
  });

  it("resolves namespace imports through the imported file only", () => {
    const files: SourceFile[] = [
      {
        path: "src/payments.ts",
        content: `export function handleRequest() { return "payments"; }`,
      },
      {
        path: "src/auth.ts",
        content: `export function handleRequest() { return "auth"; }`,
      },
      {
        path: "src/checkout.ts",
        content: `
import * as payments from "./payments";
export function checkout() { return payments.handleRequest(); }
`,
      },
    ];
    expect(callEdges(files)).toEqual([
      "checkout (src/checkout.ts) -> handleRequest (src/payments.ts)",
    ]);
  });

  it("emits no CALLS edge for an ambiguous name with no import to scope it", () => {
    const files: SourceFile[] = [
      { path: "src/a.ts", content: `export function validate() { return 1; }` },
      { path: "src/b.ts", content: `export function validate() { return 2; }` },
      { path: "src/c.ts", content: `export function run() { return validate(); }` },
    ];
    expect(callEdges(files)).toEqual([]);
    const { report } = buildGraphWithReport(files);
    expect(report.ambiguousCalls).toEqual([
      { file: "src/c.ts", callee: "validate", candidates: 2 },
    ]);
  });

  it("does not link an external import to a same-named local function", () => {
    const edges = callEdges([
      { path: "src/util.ts", content: `export function parse() { return 1; }` },
      {
        path: "src/main.ts",
        content: `
import { parse } from "some-external-lib";
export function run() { return parse(); }
`,
      },
    ]);
    expect(edges).toEqual([]);
  });

  it("attributes calls inside arrow functions to the assigned name", () => {
    const edges = callEdges([
      {
        path: "src/a.ts",
        content: `
export function target() { return 1; }
export const caller = () => target();
export const bystander = () => 2;
`,
      },
    ]);
    expect(edges).toEqual(["caller (src/a.ts) -> target (src/a.ts)"]);
  });

  it("attributes calls to class methods and resolves method calls in scope", () => {
    const files: SourceFile[] = [
      {
        path: "src/service.ts",
        content: `
class PaymentService {
  load() { return 1; }
  charge() { return this.load(); }
}
export { PaymentService };
`,
      },
      {
        path: "src/checkout.ts",
        content: `
import { PaymentService } from "./service";
export class Checkout {
  run(service: PaymentService) { return service.charge(); }
}
`,
      },
    ];
    expect(callEdges(files)).toEqual([
      "charge (src/service.ts) -> load (src/service.ts)",
      "run (src/checkout.ts) -> charge (src/service.ts)",
    ]);
  });

  it("attributes Python calls per function and scopes from-imports", () => {
    const edges = callEdges([
      {
        path: "src/payments.py",
        content: `
def handle_request():
    return "payments"

def process_payment():
    return handle_request()
`,
      },
      {
        path: "src/auth.py",
        content: `
def handle_request():
    return "auth"
`,
      },
      {
        path: "src/checkout.py",
        content: `
from payments import handle_request

def checkout():
    return handle_request()

def helper():
    return 1
`,
      },
    ]);

    expect(edges).toEqual([
      "checkout (src/checkout.py) -> handle_request (src/payments.py)",
      "process_payment (src/payments.py) -> handle_request (src/payments.py)",
    ]);
  });

  it("resolves Python aliased from-imports", () => {
    const edges = callEdges([
      {
        path: "src/payments.py",
        content: `def handle_request():\n    return "payments"\n`,
      },
      {
        path: "src/auth.py",
        content: `def handle_request():\n    return "auth"\n`,
      },
      {
        path: "src/checkout.py",
        content: `from payments import handle_request as pay\n\ndef checkout():\n    return pay()\n`,
      },
    ]);
    expect(edges).toEqual([
      "checkout (src/checkout.py) -> handle_request (src/payments.py)",
    ]);
  });

  it("builds IMPORTS edges for relative imports and produces deterministic ids", () => {
    const files: SourceFile[] = [
      { path: "src/main.ts", content: `import { x } from "./util";\nexport function run() { return x(); }` },
      { path: "src/util.ts", content: `export function x() { return 1; }` },
    ];
    const first = buildGraph(files);
    const second = buildGraph(files);
    expect(edgeList(first, "IMPORTS")).toEqual([
      "main.ts (src/main.ts) -> util.ts (src/util.ts)",
    ]);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});
