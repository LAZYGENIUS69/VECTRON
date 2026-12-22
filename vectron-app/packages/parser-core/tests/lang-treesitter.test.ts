import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import {
  buildGraphWithReport,
  disposeTreeSitter,
  initTreeSitter,
  parseFile,
  type GraphData,
  type SourceFile,
} from "../src/index.js";

function wasm(rel: string): string {
  return fileURLToPath(new URL(`../../../node_modules/${rel}`, import.meta.url));
}

beforeAll(async () => {
  const ok = await initTreeSitter({
    treeSitterWasm: wasm("web-tree-sitter/web-tree-sitter.wasm"),
    javaGrammarWasm: wasm("tree-sitter-java/tree-sitter-java.wasm"),
    kotlinGrammarWasm: wasm("@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm"),
  });
  expect(ok).toBe(true);
});

afterAll(() => {
  disposeTreeSitter();
});

function edgesOf(graph: GraphData, kind: string): { source: string; target: string; confidence?: string }[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges
    .filter((e) => e.kind === kind)
    .map((e) => {
      const s = byId.get(e.source)!;
      const t = byId.get(e.target)!;
      return {
        source: `${s.filePath}:${s.qualifiedName ?? s.label}`,
        target: `${t.filePath}:${t.qualifiedName ?? t.label}`,
        confidence: e.confidence,
      };
    });
}

function callTargets(graph: GraphData, sourceSuffix: string, targetSuffix: string): boolean {
  return edgesOf(graph, "CALLS").some(
    (e) => e.source.endsWith(sourceSuffix) && e.target.endsWith(targetSuffix),
  );
}

describe("Java tree-sitter parsing", () => {
  it("resolves duplicate method names per class, static imports, wildcard imports, same-package use, constructors and inner classes", () => {
    const files: SourceFile[] = [
      {
        path: "src/com/ex/A.java",
        content: `package com.ex;
import static com.ex.Util.staticHelper;
import static com.ex.Helpers.*;
import com.ex.other.*;
import com.ex.sub.Box;

public class A extends Base implements Iface, Runnable {
  private B field = new B();
  A() { this(1); }
  A(int a) { super(); }
  @Override public void run() {
    first();
    field.work();
    second.work();
    Util.staticMethod();
    staticHelper();
    wildcardStaticHelper();
    Box box = new Box();
    box.open();
    Wild w = new Wild();
    w.wild();
    new Outer.Inner().innerCall();
    this.first();
    second.first();
  }
  void first() {}
}

class Second {
  void first() {}
  void run() { first(); }
}
`,
      },
      {
        path: "src/com/ex/B.java",
        content: `package com.ex;
public class B {
  public void work() {}
}
`,
      },
      {
        path: "src/com/ex/Second.java",
        content: `package com.ex;
public class Second {
  public void first() {}
  public void work() {}
}
`,
      },
      {
        path: "src/com/ex/Base.java",
        content: `package com.ex;
public class Base {
  public void baseMethod() {}
  public void run() {}
}
`,
      },
      {
        path: "src/com/ex/Iface.java",
        content: `package com.ex;
public interface Iface {
  void run();
}
`,
      },
      {
        path: "src/com/ex/Util.java",
        content: `package com.ex;
public class Util {
  public static void staticMethod() {}
  public static void staticHelper() {}
}
`,
      },
      {
        path: "src/com/ex/Helpers.java",
        content: `package com.ex;
public class Helpers {
  public static void wildcardStaticHelper() {}
}
`,
      },
      {
        path: "src/com/ex/sub/Box.java",
        content: `package com.ex.sub;
public class Box {
  public void open() {}
}
`,
      },
      {
        path: "src/com/ex/other/Wild.java",
        content: `package com.ex.other;
public class Wild {
  public void wild() {}
}
`,
      },
      {
        path: "src/com/ex/Outer.java",
        content: `package com.ex;
public class Outer {
  public static class Inner {
    public Inner() {}
    public void innerCall() {}
  }
}
`,
      },
    ];
    const { graph, report } = buildGraphWithReport(files);
    expect(report.warnings).toEqual([]);

    // Duplicate method names: A.run calls A.first only; Second.run calls Second.first only.
    const calls = edgesOf(graph, "CALLS");
    expect(calls.some((e) => e.source.endsWith("A.run") && e.target.endsWith("Second.first"))).toBe(false);
    expect(calls.some((e) => e.source.endsWith("Second.run") && e.target.endsWith("A.first"))).toBe(false);
    expect(callTargets(graph, "A.run", "A.first")).toBe(true);
    expect(callTargets(graph, "Second.run", "Second.first")).toBe(true);

    // Static single import, static wildcard import, explicit type import, wildcard type import.
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Util.staticHelper"))?.confidence).toBe("exact");
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Helpers.wildcardStaticHelper"))?.confidence).toBe("imported-file");
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Util.staticMethod"))?.confidence).toBe("receiver-type");
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Box.open"))?.confidence).toBe("receiver-type");
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Wild.wild"))?.confidence).toBe("receiver-type");

    // Same-package class, same-package field/type resolution, constructor calls.
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("B.work"))?.confidence).toBe("receiver-type");
    expect(calls.find((e) => e.source.endsWith("A") && e.target.endsWith("B"))?.confidence).toBe("same-package");
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Box"))?.confidence).toBe("exact");
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Wild"))?.confidence).toBe("imported-file");

    // Inner class node keyed by qualified name.
    expect(graph.nodes.some((n) => n.qualifiedName === "Outer.Inner")).toBe(true);
    expect(calls.find((e) => e.source.endsWith("A.run") && e.target.endsWith("Outer.Inner"))?.confidence).toBe("same-package");
    expect(callTargets(graph, "A.run", "Outer.Inner.innerCall")).toBe(true);

    // Constructor delegation: this(...) -> own class; super() -> superclass.
    expect(calls.find((e) => e.source.endsWith("A") && e.target.endsWith("Base"))?.confidence).toBe("supertype");

    // Heritage and overrides.
    expect(edgesOf(graph, "EXTENDS").some((e) => e.source.endsWith("A") && e.target.endsWith("Base"))).toBe(true);
    expect(edgesOf(graph, "IMPLEMENTS").some((e) => e.source.endsWith("A") && e.target.endsWith("Iface"))).toBe(true);
    expect(edgesOf(graph, "OVERRIDES").some((e) => e.source.endsWith("A.run") && e.target.endsWith("Base.run"))).toBe(true);
    expect(edgesOf(graph, "OVERRIDES").some((e) => e.source.endsWith("A.run") && e.target.endsWith("Iface.run"))).toBe(true);

    // IMPORTS edges from single imports.
    expect(edgesOf(graph, "IMPORTS").some((e) => e.target.endsWith("Box.java"))).toBe(true);
  });

  it("attributes lambdas and anonymous classes to the enclosing method, with receiver types", () => {
    const files: SourceFile[] = [
      {
        path: "src/p/Lambdas.java",
        content: `package p;
public class Lambdas {
  void run() {
    Runnable r = () -> lambdaCall();
    Runnable r2 = new Runnable() {
      public void run() { anonymousCall(); }
    };
    new Thread(() -> innerLambda()).start();
    Helper h = new Helper();
    h.help();
  }
  void lambdaCall() {}
  void anonymousCall() {}
  void innerLambda() {}
}
`,
      },
      {
        path: "src/p/Helper.java",
        content: `package p;
public class Helper {
  public void help() {}
}
`,
      },
    ];
    const { graph, report } = buildGraphWithReport(files);
    expect(report.warnings).toEqual([]);
    expect(callTargets(graph, "Lambdas.run", "Lambdas.lambdaCall")).toBe(true);
    expect(callTargets(graph, "Lambdas.run", "Lambdas.anonymousCall")).toBe(true);
    expect(callTargets(graph, "Lambdas.run", "Lambdas.innerLambda")).toBe(true);
    expect(callTargets(graph, "Lambdas.run", "Helper.help")).toBe(true);
    // No node is created for anonymous class methods named run.
    expect(graph.nodes.filter((n) => n.label === "run" && n.type === "java_method").length).toBe(1);
  });

  it("reports ambiguous wildcard type imports and emits no edge", () => {
    const files: SourceFile[] = [
      {
        path: "src/p/Use.java",
        content: `package p;
import a.*;
import b.*;
public class Use {
  void run() {
    Thing t = new Thing();
    t.act();
  }
}
`,
      },
      { path: "src/a/Thing.java", content: `package a;\npublic class Thing { public void act() {} }\n` },
      { path: "src/b/Thing.java", content: `package b;\npublic class Thing { public void act() {} }\n` },
    ];
    const { graph, report } = buildGraphWithReport(files);
    expect(report.ambiguousCalls.some((a) => a.file === "src/p/Use.java" && a.callee === "Thing" && a.candidates === 2)).toBe(true);
    expect(edgesOf(graph, "CALLS").some((e) => e.source.endsWith("Use.run") && e.target.endsWith("Thing"))).toBe(false);
  });

  it("keeps a File node and a warning on syntax errors, and scans imports for oversized files", () => {
    const broken: SourceFile = {
      path: "src/Broken.java",
      content: `package x;
public class Broken {
  void ok() { helper(); }
  void bad( {
}
`,
    };
    const parsed = parseFile(broken.path, broken.content);
    expect(parsed?.language).toBe("java");
    expect(parsed?.warnings?.some((w) => w.code === "syntax_error")).toBe(true);
    const { graph, report } = buildGraphWithReport([broken]);
    expect(report.warnings.some((w) => w.path === "src/Broken.java" && w.code === "syntax_error")).toBe(true);
    expect(graph.nodes.some((n) => n.type === "file" && n.filePath === "src/Broken.java")).toBe(true);

    const largeContent = `package x;\nimport com.ex.Util;\nimport static com.ex.Helpers.*;\n${"// pad\n".repeat(400)}`;
    const large = parseFile("src/Large.java", largeContent, { maxParseBytes: 200 });
    expect(large?.parsed).toBe(false);
    expect(large?.imports).toContain("com.ex.Util");
    expect(large?.imports).toContain("com.ex.Helpers");
  });
});

describe("Kotlin tree-sitter parsing", () => {
  it("resolves alias imports, wildcard imports, same-package functions, construction and receiver types", () => {
    const files: SourceFile[] = [
      {
        path: "src/com/ex/K.kt",
        content: `package com.ex

import com.ex.sub.Foo as BarAlias
import com.ex.other.*

class K(val name: String) {
    val field: B = B()

    fun run() {
        val b: B = B()
        b.work()
        field.work()
        val alias: BarAlias = BarAlias()
        alias.aliased()
        val w = WildType()
        w.wildCall()
        samePkgFun()
        ownFun()
        topLevel()
        this.helper()
        b.run()
    }

    fun helper() {}
    fun ownFun() {}
}

fun topLevel() {}
`,
      },
      {
        path: "src/com/ex/Other.kt",
        content: `package com.ex

class B {
    fun work() {}
    fun run() {}
}

fun samePkgFun() {}
`,
      },
      {
        path: "src/com/ex/sub/Foo.kt",
        content: `package com.ex.sub

class Foo {
    fun aliased() {}
}
`,
      },
      {
        path: "src/com/ex/other/Wild.kt",
        content: `package com.ex.other

class WildType {
    fun wildCall() {}
}
`,
      },
    ];
    const { graph, report } = buildGraphWithReport(files);
    expect(report.warnings).toEqual([]);
    const calls = edgesOf(graph, "CALLS");

    // Constructor and field initializer calls.
    expect(calls.find((e) => e.source.endsWith("K") && e.target.endsWith("Other.kt:B"))?.confidence).toBe("same-package");
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Other.kt:B"))?.confidence).toBe("same-package");
    // Receiver declared type and field type.
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("B.work"))?.confidence).toBe("receiver-type");
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("B.run"))?.confidence).toBe("receiver-type");
    // Alias import resolves to the original type, and the typed alias resolves its member.
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Foo.kt:Foo"))?.confidence).toBe("exact");
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Foo.aliased"))?.confidence).toBe("receiver-type");
    // Wildcard import type and receiver.
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Wild.kt:WildType"))?.confidence).toBe("imported-file");
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("WildType.wildCall"))?.confidence).toBe("receiver-type");
    // Same-package function and same-file top-level function.
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Other.kt:samePkgFun"))?.confidence).toBe("same-package");
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("K.kt:topLevel"))?.confidence).toBe("same-file");
    expect(calls.some((e) => e.source.endsWith("K.run") && e.target.endsWith("Other.kt:ownFun"))).toBe(false);
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("K.kt:K.ownFun"))?.confidence).toBe("same-file");
    expect(callTargets(graph, "K.run", "K.helper")).toBe(true);
  });

  it("resolves companions, objects, nested classes, extensions, top-level functions and supertypes", () => {
    const files: SourceFile[] = [
      {
        path: "src/com/ex/K.kt",
        content: `package com.ex

class K : Base(), Iface {
    companion object Factory {
        fun make(): K = K()
    }

    override fun run() {
        K.make()
        Factory.make()
        Util.staticMethod()
        Single.go()
        val inner = Outer.Inner()
        inner.innerCall()
        val b = B()
        b.extB()
        b.memberExt()
        super.baseRun()
        helper()
    }

    fun B.memberExt() {}
    fun helper() {}
}

class Outer {
    class Inner {
        fun innerCall() {}
    }
}

fun topCaller() {
    topLevel()
}

fun topLevel() {}
`,
      },
      {
        path: "src/com/ex/Base.kt",
        content: `package com.ex

open class Base {
    open fun baseRun() {}
}
`,
      },
      {
        path: "src/com/ex/Iface.kt",
        content: `package com.ex

interface Iface {
    fun run()
}
`,
      },
      {
        path: "src/com/ex/B.kt",
        content: `package com.ex

class B {
    fun work() {}
}
`,
      },
      {
        path: "src/com/ex/Ext.kt",
        content: `package com.ex

fun B.extB() {
    work()
}
`,
      },
      {
        path: "src/com/ex/Util.kt",
        content: `package com.ex

object Util {
    fun staticMethod() {}
}
`,
      },
      {
        path: "src/com/ex/Single.kt",
        content: `package com.ex

object Single {
    fun go() {}
}
`,
      },
    ];
    const { graph, report } = buildGraphWithReport(files);
    expect(report.warnings).toEqual([]);
    const calls = edgesOf(graph, "CALLS");

    expect(callTargets(graph, "K.run", "K.Factory.make")).toBe(true);
    expect(callTargets(graph, "K.run", "Util.staticMethod")).toBe(true);
    expect(callTargets(graph, "K.run", "Single.go")).toBe(true);
    // Nested class construction and member call.
    expect(graph.nodes.some((n) => n.qualifiedName === "Outer.Inner")).toBe(true);
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Outer.Inner.innerCall"))?.confidence).toBe("receiver-type");
    // Extension functions: top-level (same package) and member extension.
    const ext = calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Ext.kt:B.extB"));
    expect(ext?.confidence).toBe("same-package");
    expect(callTargets(graph, "Ext.kt:B.extB", "B.work")).toBe(true);
    expect(calls.some((e) => e.source.endsWith("K.run") && e.target.endsWith("memberExt"))).toBe(true);
    // super member call.
    expect(calls.find((e) => e.source.endsWith("K.run") && e.target.endsWith("Base.baseRun"))?.confidence).toBe("supertype");
    // Top-level function as caller.
    expect(callTargets(graph, "K.kt:topCaller", "K.kt:topLevel")).toBe(true);

    // Heritage and override edges.
    expect(edgesOf(graph, "EXTENDS").some((e) => e.source.endsWith("K.kt:K") && e.target.endsWith("Base.kt:Base"))).toBe(true);
    expect(edgesOf(graph, "IMPLEMENTS").some((e) => e.source.endsWith("K.kt:K") && e.target.endsWith("Iface.kt:Iface"))).toBe(true);
    expect(edgesOf(graph, "OVERRIDES").some((e) => e.source.endsWith("K.run") && e.target.endsWith("Iface.run"))).toBe(true);
  });

  it("attributes lambdas and object literals to the enclosing function and reports ambiguity", () => {
    const files: SourceFile[] = [
      {
        path: "src/p/L.kt",
        content: `package p

class L {
    fun run() {
        val f = { x: B -> x.go() }
        val o = object : Iface {
            override fun act() {
                anonCall()
            }
        }
        items.forEach { helper() }
        val b = B()
        b.work()
        boxed()
        duplicate()
    }

    fun anonCall() {}
    fun helper() {}
}

fun duplicate() {}
`,
      },
      {
        path: "src/p/Main.kt",
        content: `package p

class B {
    fun go() {}
    fun work() {}
}

fun boxed() {}
fun duplicate() {}
`,
      },
      {
        path: "src/p/Iface.kt",
        content: `package p

interface Iface {
    fun act()
}
`,
      },
    ];
    const { graph, report } = buildGraphWithReport(files);
    expect(report.warnings).toEqual([]);
    expect(callTargets(graph, "L.run", "L.anonCall")).toBe(true);
    expect(callTargets(graph, "L.run", "L.helper")).toBe(true);
    expect(callTargets(graph, "L.run", "B.go")).toBe(true);
    expect(callTargets(graph, "L.run", "B.work")).toBe(true);
    // Two top-level declarations in the same package with the same name: no edge, reported.
    expect(report.ambiguousCalls.some((a) => a.file === "src/p/L.kt" && a.callee === "duplicate" && a.candidates === 2)).toBe(true);
    expect(edgesOf(graph, "CALLS").some((e) => e.source.endsWith("L.run") && e.target.endsWith("duplicate"))).toBe(false);
  });

  it("parses .kts scripts and keeps syntax error warnings", () => {
    const kts = parseFile(
      "build.gradle.kts",
      `plugins {
    id("java")
}

fun configure() {
    helper()
}
`,
    );
    expect(kts?.language).toBe("kotlin");
    expect(kts?.warnings ?? []).toEqual([]);
    expect(kts?.topLevelFunctions?.some((f) => f.name === "configure")).toBe(true);

    const broken = parseFile("src/Broken.kt", "package x\nclass Broken {\n    fun ok() {\n");
    expect(broken?.language).toBe("kotlin");
    expect(broken?.warnings?.some((w) => w.code === "syntax_error")).toBe(true);
    const { graph, report } = buildGraphWithReport([{ path: "src/Broken.kt", content: "package x\nclass Broken {\n    fun ok() {\n" }]);
    expect(report.warnings.some((w) => w.path === "src/Broken.kt" && w.code === "syntax_error")).toBe(true);
    expect(graph.nodes.some((n) => n.type === "file" && n.filePath === "src/Broken.kt")).toBe(true);
  });
});
