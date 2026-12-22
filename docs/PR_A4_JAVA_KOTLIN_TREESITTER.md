# PR A4 — Java and Kotlin parsing in parser-core (design note)

## Grammar source and size

- Runtime: `web-tree-sitter` 0.27.3, `web-tree-sitter.wasm` 212,756 B (84 KB gzip).
- Java: `tree-sitter-java` 0.23.5 (tree-sitter org), `tree-sitter-java.wasm` 414,641 B (50 KB gzip).
- Kotlin: `@tree-sitter-grammars/tree-sitter-kotlin` 1.1.0 (fwcd grammar), `tree-sitter-kotlin.wasm` 3,441,042 B (300 KB gzip). The grammar is large (many Kotlin rules) but gzip makes the transfer small; it is fetched only when a Kotlin file is present.
- JS/TS stays on Babel (real scope info, already fast). Python stays on the line parser for now; see the Python section.

## Lazy loading and fallback

- The parse worker only calls `initTreeSitter` when a batch contains `.java`/`.kt`/`.kts`. The runtime and each grammar load on first use per language, so a Java-only archive never fetches the Kotlin grammar.
- WASM assets are Vite `?url` imports in the client; in Node the loader takes file paths. The existing CSP already has `'wasm-unsafe-eval'` in `script-src` and `'self'` for `connect-src`/`worker-src`.
- Every tree is `delete()`d right after extraction, so per-file WASM tree memory is freed. Grammar/runtime stay loaded in the worker for the batch lifetime; workers are terminated at ingest end, which frees all WASM memory.
- If the runtime or a grammar cannot load, or a tree-sitter parse throws, `parseFile` runs the old line-based Java/Kotlin parser and adds a warning (`language` + reason). Warnings are part of the parse result and show in the Index report panel. Syntax errors are recovered by tree-sitter: partial results plus a `syntax_error` warning; the file still gets its File node. Files over `VECTRON_MAX_PARSE_BYTES` get an import-only scan (`parsed:false`), like JS/TS.

## Queries vs node walker

Chosen: a typed **node walker** in parser-core, not tree-sitter queries.

- Resolution needs data that queries cannot express: a lexical scope stack (locals, params, fields, lambdas shadowing fields), declared and inferred receiver types, `this`/`super`, anonymous-class contexts, and call records that carry the receiver expression's type.
- Queries would need many captures joined by byte ranges, and each query compile has a cost. A walker only visits relevant node types and keeps the scope in the traversal, in one pass after a symbol-collection pass per file.
- The walker uses grammar field names (`name`, `type`, `object`, `parameters`, ...) and falls back to named children where the grammar has no fields (Kotlin `class_declaration`, `navigation_expression`, `call_expression`).

## Name resolution

Two stages, matching the existing worker split:

1. **Parse worker (WASM, per file).** Pass A collects package, imports (single / static / wildcard / alias), type declarations (including nested), methods with params/return types/static/override flags, fields (including Kotlin primary-constructor properties), heritage (`extends`/`implements`), Kotlin companions/objects/extensions/top-level functions/type aliases. Pass B walks bodies with a lexical type environment and emits `ParsedCall` records: caller node key, callee, receiver text/kind, declared or locally inferred receiver type, receiver field chain, line. Calls in lambdas, anonymous classes, constructors and initializers are attributed to the enclosing named method, or to the enclosing class node for constructors/initializers.
2. **Resolve worker (no WASM, project-wide).** Builds a type index (`package + QualifiedKey → type`, simple name per package, top-level functions and extensions per package) and per-file import scopes, then resolves each call: imports (single/static/alias → `exact`), same file/class, same package, receiver declared/inferred type and field chains, `this`/`super`, inheritance walk for inherited/interface members, Java static members, Kotlin companion/object members, top-level functions, extension functions, type aliases and constructors (`new Foo()` → class node). External/unresolved names produce no edge and are not guessed. When the deciding scope has 2+ targets, no edge is emitted and the call is added to `ambiguousCalls`.

**Confidence tags** (added to `CALLS` edges as `confidence`). The master-plan tiers are `exact` (explicit import binding), `same-file`, `imported-file`, `unique-global`. New tiers, justified because Java/Kotlin add scope kinds JS lacks:

- `same-package`: resolved through the Java/Kotlin package namespace without an import (explicit language rule, stronger than a guess).
- `receiver-type`: target chosen by the receiver's declared or inferred type, or by resolving a type through a wildcard import/FQN.
- `supertype`: target found by walking the class/interface hierarchy.

`unique-global` is not used for Java/Kotlin: a unique name in the repo is not in scope without an import/package/type, so no global name guessing.

`EXTENDS`/`IMPLEMENTS` edges are emitted between project classes/interfaces only (external JDK/Android types are ignored). `OVERRIDES` edges connect a method annotated `@Override` (Java) or marked `override` (Kotlin) to the project supertype method of the same name. Nested classes get graph nodes keyed by qualified name. They are not in package scope: Kotlin/Java require `Outer.Inner` or an import for them. `.kts` files are parsed by the Kotlin grammar as scripts.

Resolution rules added after hand-verification:

- Kotlin factory functions (`Job()`, `Semaphore()`, `Channel()`) share names with interfaces. A Kotlin `new` call now tries callables in scope before the type, so it points at the factory function when one exists.
- Functions marked `@Deprecated(level = DeprecationLevel.ERROR)` (for example kotlinx.coroutines `Guidance.kt` helpers) are never call targets; real code cannot call them.
- Top-level Kotlin extension functions that need an implicit receiver (for example `CoroutineScope.launch`/`async` inside a `runTest`/`supervisorScope` lambda) produce no edge: the lambda receiver type is not tracked, and a bare call is not guessed.
- Wildcard package imports (`import com.foo.*`) do not add `IMPORTS` edges to every file in the package (that made 169k edges on kotlinx.coroutines). `IMPORTS` edges are only for concrete imported types/functions and type wildcards (`import com.foo.Outer.*`).

## Measured results

Single Node process, parse worker + resolve worker in one thread, `--init` (WASM loaded before timing):

| Repo | Files parsed | Before total (parse / resolve) | After total (parse / resolve) | Edges before | Edges after (CALLS) | Ambiguous before → after |
| --- | --- | --- | --- | --- | --- | --- |
| gson (Java, 2.54 MB) | 308 | 338 ms (177 / 161) | 829 ms (722 / 107) | 131,198 | 13,325 (7,890) | 1,475 → 0 |
| kotlinx.coroutines (Kotlin, 25.8 MB) | 1,131 | 1,110 ms (719 / 391) | 3,493 ms (2,924 / 569) | 112,517 | 17,725 (8,017) | 3,485 → 757 |

- gson: 0 warnings, 0 ambiguous calls. After edges: CALLS 7,890, IMPORTS 1,085, EXTENDS 99, IMPLEMENTS 103, OVERRIDES 267. Confidence: exact 1,018, same-file 1,497, same-package 639, receiver-type 4,657, supertype 79. RSS 113 MB, heap 43 MB.
- kotlinx.coroutines: 19 warnings (1.7% of parsed files), 757 ambiguous calls (mostly expect/actual duplicates and same-name overloads). After edges: CALLS 8,017, IMPORTS 274, EXTENDS 314, IMPLEMENTS 193, OVERRIDES 545. Confidence: exact 96, same-file 2,214, same-package 1,990, receiver-type 1,067, supertype 313, imported-file 2,332. RSS 126 MB, heap 54 MB.
- Memory: 4,200 Java + 1,000 Kotlin synthetic files parsed one by one, GC every 1,000 files: `heapUsed` flat at 14–15 MB across all 5,200 files; RSS starts at 97 MB and reaches 134 MB after the last batch.
- Production browser check (headless Chrome, static build with the production CSP from `vercel.json`): Java+Kotlin zip 10 files parsed, 0 warnings, 0 CSP violations; the three WASM files and both workers loaded from `'self'`. TS-only zip parsed with zero WASM requests (lazy load).

### Accuracy (hand-verified)

Method: deterministic sample of every Nth `CALLS` edge after sorting by source file, caller and target key (step 75 for gson, 76 for kotlinx.coroutines); 105 edges per language. Each row was checked against the source: receiver declaration/inference, scope and target declaration.

- Java (gson, 7,890 edges): **105 / 105 correct (100%)**.
- Kotlin (kotlinx.coroutines, 8,012 edges in the sample set): **104 / 105 correct (99.0%)**. One wrong edge: in `StackTraceRecoveryResumeModeTest`, `withContext(wrapperDispatcher()) { ... }` was resolved to the file's private two-parameter `withContext` helper instead of `kotlinx.coroutines.withContext`; argument-type/overload resolution is not implemented.
- Note: rows that call overloaded functions point at the shared function node (method key ignores parameters).

## Known Kotlin grammar gaps

- `@tree-sitter-grammars/tree-sitter-kotlin` 1.1.0 reports `ERROR` nodes on some valid code: generic calls such as `assertFailsWith<X> { ... }`, annotated secondary constructors (`@PublishedApi internal constructor`), some `expect`/`actual` declarations. The file gets a `syntax_error` warning; declarations outside the error region are still indexed.
- Some larger files contain a whole-file `ERROR` node (for example `Channel.common.kt`); such files keep their File node and a `syntax_error` warning but yield no type/call nodes. This is why some calls to `Channel(...)` produce no edge instead of a guessed target.

## Python decision (data)

Benchmark on `psf/requests` (37 `.py` files) and `django/django` (2,943 `.py` files):

- Speed: line parser 420 ms vs tree-sitter 4,062 ms on Django (about 10× slower); 16 ms vs 119 ms on requests. Python WASM adds 457,796 B (66 KB gzip) to every Python archive.
- Accuracy: on requests, 845 of 848 distinct callee names found by tree-sitter are also recorded by the line parser (99.6% recall). The line parser records 70 extra names (7.6% of its names) that are not call nodes, mostly from docstrings/comments/strings (e.g. `helper`, `O`, `keys`).
- Decision: keep Python on the line parser in this PR. The 10× parse cost and WASM load for every Python repo outweigh fixing 7.6% false names now. Follow-up: strip strings/comments in the line scanner, or move Python later if call-site-level precision becomes a requirement.

## Left out / next

- Full overload resolution by argument types/arity and cross-file fluent-call return-type chains.
- Top-level Kotlin extension calls that rely on an implicit lambda receiver (`CoroutineScope.launch`/`async` in `runBlocking`/`runTest` lambdas); no edge is emitted.
- Kotlin grammar gaps listed above; a newer grammar or a preprocessing pass for `expect`/`actual` and annotated constructors.
- Gradle module boundary mapping (`settings.gradle(.kts)`) and annotation-processor/DI edges.
- Python migration (data above) and further Java/Kotlin recall work (method references to external types, smart casts beyond `as`/`is`).
- The legacy server-side `buildGraphWithReport` path still uses the line-based parser (with the fallback warnings); it does not init tree-sitter.
