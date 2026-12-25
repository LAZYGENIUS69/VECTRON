import { BUILTIN_TYPES, simpleTypeName } from "./lang-common.js";
import type {
  EdgeConfidence,
  EdgeKind,
  ParsedCall,
  ParsedCallArg,
  ParsedFile,
  ParsedImportDetail,
  ParsedMethodInfo,
  ParsedTypeInfo,
} from "./types.js";

export interface LangIndexFile {
  path: string;
  parsed: ParsedFile;
}

export interface LangResolveContext {
  files: LangIndexFile[];
  resolveImport: (importerPath: string, specifier: string) => string | null;
  fileNodeId: (path: string) => string | undefined;
  nodeIdFor: (path: string, key: string) => string | undefined;
  addEdge: (sourceId: string, targetId: string, kind: EdgeKind, confidence?: EdgeConfidence) => void;
  addAmbiguous: (file: string, callee: string, candidates: number) => void;
}

interface TypeEntry {
  filePath: string;
  parsed: ParsedFile;
  info: ParsedTypeInfo;
  pkg: string;
}

interface FuncEntry {
  filePath: string;
  parsed: ParsedFile;
  method: ParsedMethodInfo;
  pkg: string;
}

interface AliasEntry {
  filePath: string;
  parsed: ParsedFile;
  target: string;
  pkg: string;
}

interface TargetRef {
  filePath: string;
  key: string;
  confidence?: EdgeConfidence;
}

type CallResolution =
  | { kind: "found"; targets: TargetRef[]; returnType?: string }
  | { kind: "ambiguous"; candidates: number }
  | { kind: "none" };

type TypeLookup =
  | { kind: "found"; entry: TypeEntry; confidence: EdgeConfidence }
  | { kind: "ambiguous"; candidates: number }
  | { kind: "none" };

type MemberLookup =
  | { kind: "found"; targets: TargetRef[]; viaSuper: boolean }
  | { kind: "ambiguous"; candidates: number }
  | { kind: "none" };

interface ImportScope {
  singles: { local: string; target: string; isStatic: boolean }[];
  wildcards: { target: string; isStatic: boolean }[];
}

const NUMERIC_RANK: Record<string, number> = {
  Byte: 1, Short: 2, Int: 3, Long: 4, Float: 5, Double: 6,
};

function numericWidening(from: string, to: string): boolean {
  const a = NUMERIC_RANK[from];
  const b = NUMERIC_RANK[to];
  return a !== undefined && b !== undefined && a < b;
}

function isClassLike(kind: ParsedTypeInfo["kind"]): boolean {
  return kind === "class" || kind === "object" || kind === "enum" || kind === "record";
}

function entryId(entry: { filePath: string; info: ParsedTypeInfo }): string {
  return `${entry.filePath}\0${entry.info.key}`;
}

function dedupeTypes(entries: TypeEntry[]): TypeEntry[] {
  const seen = new Set<string>();
  const out: TypeEntry[] = [];
  for (const entry of entries) {
    const id = entryId(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(entry);
  }
  return out;
}

function dedupeTargets(targets: TargetRef[]): TargetRef[] {
  const seen = new Set<string>();
  const out: TargetRef[] = [];
  for (const target of targets) {
    const id = `${target.filePath}\0${target.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(target);
  }
  return out;
}

function dedupeFuncs(entries: FuncEntry[]): FuncEntry[] {
  const seen = new Set<string>();
  const out: FuncEntry[] = [];
  for (const entry of entries) {
    const id = `${entry.filePath}\0${entry.method.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(entry);
  }
  return out;
}

function addMulti<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

class LangIndex {
  private parsedByPath = new Map<string, ParsedFile>();
  private typesByFile = new Map<string, Map<string, TypeEntry>>();
  private typeFqns = new Map<string, TypeEntry[]>();
  private typeBySimpleInPkg = new Map<string, TypeEntry[]>();
  private funcsByPkgAndName = new Map<string, FuncEntry[]>();
  private funcByFileKey = new Map<string, FuncEntry>();
  private funcEntriesByKey = new Map<string, FuncEntry[]>();
  private aliasesByFile = new Map<string, Map<string, string>>();
  private aliasByFqn = new Map<string, AliasEntry>();
  private importsByFile = new Map<string, ImportScope>();
  private filesByPackage = new Map<string, string[]>();

  constructor(files: LangIndexFile[]) {
    for (const file of files) {
      const parsed = file.parsed;
      if (!parsed.language) continue;
      this.parsedByPath.set(file.path, parsed);
      const pkg = parsed.packageName ?? "";
      addMulti(this.filesByPackage, pkg, file.path);

      const fileTypes = new Map<string, TypeEntry>();
      this.typesByFile.set(file.path, fileTypes);
      for (const info of parsed.types ?? []) {
        const entry: TypeEntry = { filePath: file.path, parsed, info, pkg };
        fileTypes.set(info.key, entry);
        if (pkg) {
          addMulti(this.typeFqns, `${pkg}.${info.key}`, entry);
          addMulti(this.typeFqns, `${pkg}.${info.key.replace(/\./g, "$")}`, entry);
        } else {
          addMulti(this.typeFqns, info.key, entry);
        }
        const simple = simpleTypeName(info.key) ?? info.name;
        // Nested types are not in package scope: Kotlin/Java require
        // `Outer.Inner` or an import for them.
        if (!info.enclosingKey) addMulti(this.typeBySimpleInPkg, `${pkg}\0${simple}`, entry);
      }

      const aliasMap = new Map<string, string>();
      for (const alias of parsed.typeAliases ?? []) {
        aliasMap.set(alias.name, alias.target);
        const entry: AliasEntry = { filePath: file.path, parsed, target: alias.target, pkg };
        this.aliasByFqn.set(pkg ? `${pkg}.${alias.name}` : alias.name, entry);
      }
      if (aliasMap.size) this.aliasesByFile.set(file.path, aliasMap);

      for (const info of parsed.types ?? []) {
        for (const method of info.methods) {
          const entry: FuncEntry = { filePath: file.path, parsed, method, pkg };
          this.funcByFileKey.set(`${file.path}\0${method.key}`, entry);
          addMulti(this.funcEntriesByKey, `${file.path}\0${method.key}`, entry);
        }
      }
      for (const method of parsed.topLevelFunctions ?? []) {
        const entry: FuncEntry = { filePath: file.path, parsed, method, pkg };
        this.funcByFileKey.set(`${file.path}\0${method.key}`, entry);
        addMulti(this.funcEntriesByKey, `${file.path}\0${method.key}`, entry);
        addMulti(this.funcsByPkgAndName, `${pkg}\0${method.name}`, entry);
      }

      const singles: ImportScope["singles"] = [];
      const wildcards: ImportScope["wildcards"] = [];
      for (const detail of parsed.importDetails ?? []) {
        if (detail.wildcard) {
          wildcards.push({ target: detail.target, isStatic: Boolean(detail.isStatic) });
        } else if (detail.isStatic) {
          singles.push({ local: detail.alias ?? simpleTypeName(detail.target) ?? detail.target, target: detail.target, isStatic: true });
        } else {
          singles.push({ local: detail.alias ?? simpleTypeName(detail.target) ?? detail.target, target: detail.target, isStatic: false });
        }
      }
      this.importsByFile.set(file.path, { singles, wildcards });
    }
  }

  private lookupFqn(name: string): TypeLookup {
    const entries = this.typeFqns.get(name);
    if (!entries?.length) return { kind: "none" };
    const deduped = dedupeTypes(entries);
    if (deduped.length === 1) return { kind: "found", entry: deduped[0], confidence: "exact" };
    return { kind: "ambiguous", candidates: deduped.length };
  }

  resolveType(
    filePath: string,
    rawName: string | undefined,
    enclosingKey?: string,
    depth = 0,
  ): TypeLookup {
    if (!rawName || depth > 8) return { kind: "none" };
    const parsed = this.parsedByPath.get(filePath);
    if (!parsed) return { kind: "none" };
    let name = rawName.trim();
    if (name.endsWith("?")) name = name.slice(0, -1);
    if (!name) return { kind: "none" };
    if (!name.includes(".") && BUILTIN_TYPES.has(name)) return { kind: "none" };
    if (/^(void|boolean|byte|short|int|long|float|double|char|var)$/.test(name)) return { kind: "none" };

    const fileTypes = this.typesByFile.get(filePath);
    const pkg = parsed.packageName ?? "";
    const aliases = this.aliasesByFile.get(filePath);

    if (!name.includes(".")) {
      const aliasTarget = aliases?.get(name);
      if (aliasTarget && aliasTarget !== name) {
        return this.resolveType(filePath, aliasTarget, enclosingKey, depth + 1);
      }
      // Nested type inside the enclosing type chain.
      let cur = enclosingKey;
      while (cur) {
        const nested = fileTypes?.get(`${cur}.${name}`);
        if (nested) return { kind: "found", entry: nested, confidence: "same-file" };
        cur = fileTypes?.get(cur)?.info.enclosingKey;
      }
      const direct = fileTypes?.get(name);
      if (direct) return { kind: "found", entry: direct, confidence: "same-file" };
      if (fileTypes) {
        const nestedMatches: TypeEntry[] = [];
        for (const entry of fileTypes.values()) {
          if (entry.info.key.endsWith(`.${name}`)) nestedMatches.push(entry);
        }
        if (nestedMatches.length === 1) return { kind: "found", entry: nestedMatches[0], confidence: "same-file" };
        if (nestedMatches.length > 1) return { kind: "ambiguous", candidates: nestedMatches.length };
      }

      // Explicit single imports (and aliases).
      const scope = this.importsByFile.get(filePath);
      let blockedByImport = false;
      for (const single of scope?.singles ?? []) {
        if (single.local !== name) continue;
        const fq = this.lookupFqn(single.target);
        if (fq.kind === "found") return { kind: "found", entry: fq.entry, confidence: "exact" };
        if (fq.kind === "ambiguous") return fq;
        const aliasEntry = this.aliasByFqn.get(single.target);
        if (aliasEntry) {
          const r = this.resolveType(aliasEntry.filePath, aliasEntry.target, undefined, depth + 1);
          if (r.kind === "found") return { kind: "found", entry: r.entry, confidence: "exact" };
          if (r.kind === "ambiguous") return r;
        }
        blockedByImport = true;
      }
      if (!blockedByImport) {
        const samePkg = dedupeTypes(this.typeBySimpleInPkg.get(`${pkg}\0${name}`) ?? []);
        if (samePkg.length === 1) return { kind: "found", entry: samePkg[0], confidence: "same-package" };
        if (samePkg.length > 1) return { kind: "ambiguous", candidates: samePkg.length };
      }

      // Wildcard imports.
      const wild: TypeEntry[] = [];
      for (const w of scope?.wildcards ?? []) {
        if (w.isStatic) continue;
        const fq = this.lookupFqn(`${w.target}.${name}`);
        if (fq.kind === "found") wild.push(fq.entry);
        else if (fq.kind === "ambiguous") return fq;
        const aliasEntry = this.aliasByFqn.get(`${w.target}.${name}`);
        if (aliasEntry) {
          const r = this.resolveType(aliasEntry.filePath, aliasEntry.target, undefined, depth + 1);
          if (r.kind === "found") wild.push(r.entry);
        }
        const targetType = this.lookupFqn(w.target);
        if (targetType.kind === "found") {
          const nested = this.typesByFile.get(targetType.entry.filePath)?.get(`${targetType.entry.info.key}.${name}`);
          if (nested) wild.push(nested);
        }
      }
      const dedupWild = dedupeTypes(wild);
      if (dedupWild.length === 1) return { kind: "found", entry: dedupWild[0], confidence: "imported-file" };
      if (dedupWild.length > 1) return { kind: "ambiguous", candidates: dedupWild.length };
      return { kind: "none" };
    }

    // Dotted name: FQN, alias FQN, or Outer.Inner resolved through an outer type.
    const fq = this.lookupFqn(name);
    if (fq.kind === "found") return fq;
    if (fq.kind === "ambiguous") return fq;
    const aliasFq = this.aliasByFqn.get(name);
    if (aliasFq) {
      const r = this.resolveType(aliasFq.filePath, aliasFq.target, undefined, depth + 1);
      if (r.kind !== "none") return r;
    }
    const dot = name.indexOf(".");
    const head = name.slice(0, dot);
    const rest = name.slice(dot + 1);
    const headLookup = this.resolveType(filePath, head, enclosingKey, depth + 1);
    if (headLookup.kind === "found") {
      const nested = this.typesByFile.get(headLookup.entry.filePath)?.get(`${headLookup.entry.info.key}.${rest}`);
      if (nested) return { kind: "found", entry: nested, confidence: headLookup.confidence };
    }
    return { kind: "none" };
  }

  private resolvedSuperTypes(entry: TypeEntry): TypeEntry[] {
    const out: TypeEntry[] = [];
    const seen = new Set<string>();
    for (const st of entry.info.superTypes) {
      const r = this.resolveType(entry.filePath, st.name, entry.info.enclosingKey);
      if (r.kind !== "found") continue;
      const id = entryId(r.entry);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(r.entry);
    }
    return out;
  }

  private findField(
    entry: TypeEntry,
    name: string,
    visited: Set<string>,
  ): { type?: string; declaring: TypeEntry } | null {
    const id = entryId(entry);
    if (visited.has(id)) return null;
    visited.add(id);
    for (const field of entry.info.fields) {
      if (field.name === name) return { type: field.type, declaring: entry };
    }
    for (const sup of this.resolvedSuperTypes(entry)) {
      const found = this.findField(sup, name, visited);
      if (found) return found;
    }
    return null;
  }

  private findMembers(
    entry: TypeEntry,
    name: string,
    mode: "instance" | "static" | "any",
    includeCompanion: boolean,
    visited = new Set<string>(),
    call?: ParsedCall,
  ): MemberLookup {
    const id = entryId(entry);
    if (visited.has(id)) return { kind: "none" };
    visited.add(id);
    const own = entry.info.methods.filter(
      (m) =>
        m.name === name &&
        !m.isExtension &&
        !m.isDeprecatedError &&
        (mode === "instance" || mode === "any" || Boolean(m.isStatic)),
    );
    if (own.length) {
      // With a call, skip overloads that cannot take its arguments so a deeper
      // supertype overload can still match (for example JobSupport.start()).
      const fit = call
        ? own.filter((m) => {
            const s = this.scoreOverload(m, call);
            return !s || s.compatible;
          })
        : own;
      if (fit.length) {
        return {
          kind: "found",
          targets: dedupeTargets(fit.map((m) => ({ filePath: entry.filePath, key: m.key }))),
          viaSuper: false,
        };
      }
    }
    if (mode === "static" && includeCompanion && entry.info.companionKey) {
      const comp = this.typesByFile.get(entry.filePath)?.get(entry.info.companionKey);
      if (comp) {
        const compMethods = comp.info.methods.filter(
          (m) => m.name === name && !m.isExtension && !m.isDeprecatedError && Boolean(m.isStatic),
        );
        if (compMethods.length) {
          return {
            kind: "found",
            targets: dedupeTargets(compMethods.map((m) => ({ filePath: comp.filePath, key: m.key }))),
            viaSuper: false,
          };
        }
      }
    }
    const supers = this.resolvedSuperTypes(entry);
    const extendsGroup = supers.filter((s) => isClassLike(s.info.kind));
    const implGroup = supers.filter((s) => !isClassLike(s.info.kind));
    for (const sup of extendsGroup) {
      const r = this.findMembers(sup, name, mode, includeCompanion, visited, call);
      if (r.kind === "found") return { kind: "found", targets: r.targets, viaSuper: true };
      if (r.kind === "ambiguous") return r;
    }
    const collected: TargetRef[] = [];
    for (const sup of implGroup) {
      const r = this.findMembers(sup, name, mode, includeCompanion, visited, call);
      if (r.kind === "found") collected.push(...r.targets);
    }
    const deduped = dedupeTargets(collected);
    if (deduped.length === 1) return { kind: "found", targets: deduped, viaSuper: true };
    if (deduped.length > 1) return { kind: "ambiguous", candidates: deduped.length };
    return { kind: "none" };
  }

  private findMethodInSuperTypes(
    entry: TypeEntry,
    name: string,
    mode: "instance" | "static" | "any",
    explicitSuperType?: string,
  ): MemberLookup {
    let supers: TypeEntry[];
    if (explicitSuperType) {
      const r = this.resolveType(entry.filePath, explicitSuperType, entry.info.enclosingKey);
      supers = r.kind === "found" ? [r.entry] : [];
      if (r.kind === "ambiguous") return r;
    } else {
      supers = this.resolvedSuperTypes(entry);
    }
    const visited = new Set<string>([entryId(entry)]);
    const extendsGroup = supers.filter((s) => isClassLike(s.info.kind));
    const implGroup = supers.filter((s) => !isClassLike(s.info.kind));
    for (const sup of extendsGroup) {
      const r = this.findMembers(sup, name, mode, true, visited);
      if (r.kind === "found") return { kind: "found", targets: r.targets, viaSuper: true };
      if (r.kind === "ambiguous") return r;
    }
    const collected: TargetRef[] = [];
    for (const sup of implGroup) {
      const r = this.findMembers(sup, name, mode, true, visited);
      if (r.kind === "found") collected.push(...r.targets);
    }
    const deduped = dedupeTargets(collected);
    if (deduped.length === 1) return { kind: "found", targets: deduped, viaSuper: true };
    if (deduped.length > 1) return { kind: "ambiguous", candidates: deduped.length };
    return { kind: "none" };
  }

  private applyChain(
    start: TypeEntry,
    members: string[],
    rootIsType: boolean,
  ): { kind: "found"; entry: TypeEntry; valueLike: boolean } | { kind: "ambiguous"; candidates: number } | { kind: "none" } {
    let cur = start;
    let typeLike = rootIsType;
    let valueLike = !rootIsType;
    for (const member of members) {
      if (!member) continue;
      if (typeLike) {
        const nested = this.typesByFile.get(cur.filePath)?.get(`${cur.info.key}.${member}`);
        if (nested) {
          cur = nested;
          continue;
        }
      }
      const field = this.findField(cur, member, new Set());
      if (!field) return { kind: "none" };
      if (!field.type) return { kind: "none" };
      const t = this.resolveType(field.declaring.filePath, field.type, field.declaring.info.key);
      if (t.kind === "found") {
        cur = t.entry;
        typeLike = false;
        valueLike = true;
        continue;
      }
      if (t.kind === "ambiguous") return { kind: "ambiguous", candidates: t.candidates };
      return { kind: "none" };
    }
    return { kind: "found", entry: cur, valueLike };
  }

  private extMatches(receiverEntry: TypeEntry, extReceiverText: string | undefined, depth = 0): boolean {
    if (!extReceiverText || depth > 5) return false;
    const simple = simpleTypeName(extReceiverText);
    if (!simple) return false;
    if (receiverEntry.info.name === simple) return true;
    if (receiverEntry.info.key === extReceiverText) return true;
    for (const sup of this.resolvedSuperTypes(receiverEntry)) {
      if (this.extMatches(sup, extReceiverText, depth + 1)) return true;
    }
    return false;
  }

  private findExtension(
    callerFilePath: string,
    callerParsed: ParsedFile,
    callerTypeKey: string | undefined,
    callee: string,
    receiverEntry: TypeEntry,
  ): MemberLookup {
    // Member extensions declared in the caller's enclosing types.
    let curKey = callerTypeKey;
    while (curKey) {
      const cur = this.typesByFile.get(callerFilePath)?.get(curKey);
      if (!cur) break;
      const own = cur.info.methods.filter(
        (m) =>
          m.isExtension &&
          !m.isDeprecatedError &&
          m.name === callee &&
          this.extMatches(receiverEntry, m.extensionReceiver),
      );
      if (own.length) {
        return {
          kind: "found",
          targets: dedupeTargets(own.map((m) => ({ filePath: cur.filePath, key: m.key, confidence: "receiver-type" as EdgeConfidence }))),
          viaSuper: false,
        };
      }
      curKey = cur.info.enclosingKey;
    }
    const scope = this.importsByFile.get(callerFilePath);
    const pkg = callerParsed.packageName ?? "";
    // Explicit imports (including aliases).
    for (const single of scope?.singles ?? []) {
      if (single.isStatic || single.local !== callee) continue;
      const last = simpleTypeName(single.target);
      if (!last) continue;
      const pkgPart = single.target.slice(0, single.target.length - last.length - 1);
      const fns = dedupeFuncs(
        (this.funcsByPkgAndName.get(`${pkgPart}\0${last}`) ?? []).filter(
          (f) =>
            f.method.isExtension &&
            !f.method.isDeprecatedError &&
            f.method.name === callee &&
            this.extMatches(receiverEntry, f.method.extensionReceiver),
        ),
      );
      if (fns.length >= 1) {
        return {
          kind: "found",
          targets: fns.map((f) => ({ filePath: f.filePath, key: f.method.key, confidence: "exact" as EdgeConfidence })),
          viaSuper: false,
        };
      }
    }
    // Same file.
    const sameFile = dedupeFuncs(
      (callerParsed.topLevelFunctions ?? [])
        .filter(
          (m) =>
            m.isExtension &&
            !m.isDeprecatedError &&
            m.name === callee &&
            this.extMatches(receiverEntry, m.extensionReceiver),
        )
        .map((m) => ({ filePath: callerFilePath, parsed: callerParsed, method: m, pkg })),
    );
    if (sameFile.length >= 1) {
      return {
        kind: "found",
        targets: sameFile.map((f) => ({ filePath: f.filePath, key: f.method.key, confidence: "same-file" as EdgeConfidence })),
        viaSuper: false,
      };
    }
    // Same package.
    const pkgFns = dedupeFuncs(
      (this.funcsByPkgAndName.get(`${pkg}\0${callee}`) ?? []).filter(
        (f) =>
          f.method.isExtension &&
          !f.method.isDeprecatedError &&
          this.extMatches(receiverEntry, f.method.extensionReceiver),
      ),
    );
    if (pkgFns.length >= 1) {
      return {
        kind: "found",
        targets: pkgFns.map((f) => ({ filePath: f.filePath, key: f.method.key, confidence: "same-package" as EdgeConfidence })),
        viaSuper: false,
      };
    }
    // Wildcard imports.
    const wild: TargetRef[] = [];
    for (const w of scope?.wildcards ?? []) {
      if (w.isStatic) continue;
      for (const fn of this.funcsByPkgAndName.get(`${w.target}\0${callee}`) ?? []) {
        if (
          fn.method.isExtension &&
          !fn.method.isDeprecatedError &&
          this.extMatches(receiverEntry, fn.method.extensionReceiver)
        ) {
          wild.push({ filePath: fn.filePath, key: fn.method.key, confidence: "imported-file" });
        }
      }
    }
    const dedupWild = dedupeTargets(wild);
    if (dedupWild.length >= 1) return { kind: "found", targets: dedupWild, viaSuper: false };
    return { kind: "none" };
  }

  private resolveImportTargetAsType(target: string, callee: string): TypeLookup {
    const direct = this.lookupFqn(target);
    if (direct.kind !== "none") return direct;
    const aliasEntry = this.aliasByFqn.get(target);
    if (aliasEntry) {
      return this.resolveType(aliasEntry.filePath, aliasEntry.target, undefined);
    }
    // import com.foo.Outer.Companion.make: owner type + member.
    const last = simpleTypeName(target);
    if (last) {
      const prefix = target.slice(0, target.length - last.length - 1);
      const owner = this.lookupFqn(prefix);
      if (owner.kind === "found" && callee === last) {
        const member = this.findMembers(owner.entry, callee, "static", true);
        if (member.kind === "found" && member.targets.length === 1) {
          // Callable/member import resolves to the member's owner type only
          // when no callable node is indexed; keep caller handling in resolveBare.
          return { kind: "none" };
        }
      }
    }
    return { kind: "none" };
  }

  private overloadEntries(target: { filePath: string; key: string }): FuncEntry[] {
    return this.funcEntriesByKey.get(`${target.filePath}\0${target.key}`) ?? [];
  }

  /** Compatibility and score of one method signature for a call's arguments. */
  private scoreOverload(method: ParsedMethodInfo, call: ParsedCall): { compatible: boolean; score: number } | null {
    const params = method.params;
    if (!params) return null;
    let args: ParsedCallArg[] | undefined = call.args;
    if (!args) {
      if (call.argCount === undefined) return null;
      args = Array.from({ length: call.argCount }, () => ({}));
    }
    const lastArg = args[args.length - 1];
    let trailingLambdaIdx = -1;
    if (lastArg?.isLambda) {
      for (let i = params.length - 1; i >= 0; i -= 1) {
        if (params[i].isFunctionType) {
          trailingLambdaIdx = i;
          break;
        }
      }
    }
    const varargIdx = params.findIndex((p) => p.isVararg);
    const bound = new Map<number, ParsedCallArg>();
    let positional = 0;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (i === args.length - 1 && trailingLambdaIdx >= 0) {
        bound.set(trailingLambdaIdx, arg);
        continue;
      }
      if (arg.name) {
        const idx = params.findIndex((p) => p.name === arg.name);
        if (idx < 0) return { compatible: false, score: -Infinity };
        bound.set(idx, arg);
        continue;
      }
      while (positional < params.length && positional === trailingLambdaIdx) positional += 1;
      if (positional < params.length) {
        bound.set(positional, arg);
        positional += 1;
      } else if (varargIdx < 0) {
        return { compatible: false, score: -Infinity };
      }
    }
    for (let i = 0; i < params.length; i += 1) {
      if (bound.has(i)) continue;
      if (params[i].hasDefault || params[i].isVararg) continue;
      return { compatible: false, score: -Infinity };
    }
    let score = 0;
    for (const [idx, arg] of bound) {
      const param = params[idx];
      if (!param) return { compatible: false, score: -Infinity };
      if (arg.isLambda && !param.isFunctionType) {
        // A lambda cannot fill a non-function parameter.
        return { compatible: false, score: -Infinity };
      }
      if (param.isFunctionType) {
        score += arg.isLambda ? 4 : -2;
        continue;
      }
      if (arg.type && param.type) {
        const at = simpleTypeName(arg.type);
        const pt = simpleTypeName(param.type);
        if (at === pt) {
          score += 3;
        } else if (pt === "Any" || pt === "Object") {
          score += 1;
        } else if (at && pt && numericWidening(at, pt)) {
          score += 1;
        } else if (BUILTIN_TYPES.has(pt ?? "") || BUILTIN_TYPES.has(at ?? "")) {
          // Known incompatible built-in types: the overload does not apply.
          return { compatible: false, score: -Infinity };
        } else {
          score -= 0.5;
        }
      }
    }
    return { compatible: true, score };
  }

  /** Keeps the best-matching overloads; falls back to all when no signature matches. */
  private pickBestMethods<T extends { method: ParsedMethodInfo }>(entries: T[], call: ParsedCall): T[] {
    if (!entries.length) return entries;
    if (call.argCount === undefined && !call.args) return entries;
    let bestScore = -Infinity;
    let anyScored = false;
    const scored: { entry: T; compatible: boolean; score: number }[] = [];
    for (const entry of entries) {
      const s = this.scoreOverload(entry.method, call);
      if (!s) continue;
      anyScored = true;
      scored.push({ entry, ...s });
      if (s.compatible && s.score > bestScore) bestScore = s.score;
    }
    if (!anyScored) return entries;
    const compatible = scored.filter((s) => s.compatible);
    if (!compatible.length) return entries;
    return compatible.filter((s) => s.score === bestScore).map((s) => s.entry);
  }

  private pickOverloadTargets(targets: TargetRef[], call: ParsedCall): TargetRef[] {
    if (call.argCount === undefined && !call.args) return targets;
    const scored: { target: TargetRef; score: number }[] = [];
    let anyScored = false;
    let anyCompatible = false;
    for (const target of targets) {
      const entries = this.overloadEntries(target);
      if (!entries.length) continue;
      let targetBest = -Infinity;
      let targetScored = false;
      for (const entry of entries) {
        const s = this.scoreOverload(entry.method, call);
        if (!s) continue;
        targetScored = true;
        anyScored = true;
        if (s.compatible) {
          anyCompatible = true;
          if (s.score > targetBest) targetBest = s.score;
        }
      }
      if (targetScored && targetBest > -Infinity) scored.push({ target, score: targetBest });
    }
    // No signature information (or nothing matches): keep the name-based candidates.
    if (!anyScored || !anyCompatible) return targets;
    let best = -Infinity;
    for (const s of scored) if (s.score > best) best = s.score;
    const out: TargetRef[] = [];
    const seen = new Set<string>();
    for (const s of scored) {
      if (s.score !== best) continue;
      const id = `${s.target.filePath}\0${s.target.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(s.target);
    }
    return out.length ? out : targets;
  }

  private callReturnType(targets: TargetRef[], call: ParsedCall): string | undefined {
    if (targets.length !== 1) return undefined;
    const entries = this.overloadEntries(targets[0]);
    if (!entries.length) return undefined;
    const best = this.pickBestMethods(entries, call);
    const returns = new Set(
      best.map((e) => e.method.returnType).filter((r): r is string => Boolean(r)),
    );
    if (returns.size !== 1) return undefined;
    return [...returns][0];
  }

  private resolveImplicitLambdaReceiver(
    filePath: string,
    parsed: ParsedFile,
    call: ParsedCall,
    callerTypeKey: string | undefined,
    callerEntry: TypeEntry | undefined,
    callerExtEntry: TypeEntry | undefined,
    depth: number,
  ): CallResolution {
    if (parsed.language !== "kotlin" || !call.lambdaRefs?.length) return { kind: "none" };
    for (let i = call.lambdaRefs.length - 1; i >= 0; i -= 1) {
      const ref = call.lambdaRefs[i];
      const outer: ParsedCall = {
        caller: null,
        callerType: ref.callerType ?? callerTypeKey,
        callee: ref.callee,
        callKind: ref.callKind ?? "call",
        receiverKind: ref.receiverKind,
        receiver: ref.receiver,
        receiverType: ref.receiverType,
        receiverRootType: ref.receiverRootType,
        receiverMembers: ref.receiverMembers,
        receiverRootIsLocal: ref.receiverRootIsLocal,
        receiverRootIsType: ref.receiverRootIsType,
        receiverCall: ref.receiverCall,
        argCount: ref.argCount,
        args: ref.args,
      };
      const outerRes = this.resolveCallRecord(filePath, parsed, outer, callerTypeKey, callerEntry, callerExtEntry, depth + 1);
      if (outerRes.kind !== "found") continue;
      for (const target of outerRes.targets) {
        const entries = this.overloadEntries(target);
        if (!entries.length) continue;
        const best = this.pickBestMethods(entries, outer);
        for (const entry of best) {
          const params = entry.method.params ?? [];
          const fnParams = params.filter((p) => p.isFunctionType && p.functionReceiver);
          const param = fnParams[fnParams.length - 1];
          if (!param?.functionReceiver) continue;
          const recv = this.resolveType(filePath, param.functionReceiver, entry.method.ownerKey ?? callerTypeKey);
          if (recv.kind !== "found") continue;
          const member = this.findMembers(recv.entry, call.callee, "instance", false);
          if (member.kind === "ambiguous") return member;
          if (member.kind === "found") {
            const chosen = dedupeTargets(
              this.pickOverloadTargets(
                member.targets.map((t) => ({ ...t, confidence: "receiver-type" as EdgeConfidence })),
                call,
              ),
            );
            if (chosen.length === 1) return { kind: "found", targets: chosen, returnType: this.callReturnType(chosen, call) };
            if (chosen.length > 1) return { kind: "ambiguous", candidates: chosen.length };
          }
          const ext = this.findExtension(filePath, parsed, callerTypeKey, call.callee, recv.entry);
          if (ext.kind === "ambiguous") return ext;
          if (ext.kind === "found") {
            const chosen = dedupeTargets(
              this.pickOverloadTargets(
                ext.targets.map((t) => ({ ...t, confidence: "receiver-type" as EdgeConfidence })),
                call,
              ),
            );
            if (chosen.length === 1) return { kind: "found", targets: chosen, returnType: this.callReturnType(chosen, call) };
            if (chosen.length > 1) return { kind: "ambiguous", candidates: chosen.length };
          }
        }
      }
    }
    return { kind: "none" };
  }

  private resolveCallRecord(
    filePath: string,
    parsed: ParsedFile,
    call: ParsedCall,
    callerTypeKey: string | undefined,
    callerEntry: TypeEntry | undefined,
    callerExtEntry: TypeEntry | undefined,
    depth: number,
  ): CallResolution {
    if (depth > 6) return { kind: "none" };
    const finish = (lookup: MemberLookup, fallback?: EdgeConfidence, overrideConfidence?: EdgeConfidence): CallResolution => {
      if (lookup.kind === "ambiguous") return lookup;
      if (lookup.kind === "none") return { kind: "none" };
      let targets: TargetRef[] = lookup.targets.map((t) => ({
        ...t,
        confidence: overrideConfidence ?? t.confidence ?? (lookup.viaSuper ? ("supertype" as EdgeConfidence) : fallback),
      }));
      if (parsed.language === "kotlin") targets = this.pickOverloadTargets(targets, call);
      const deduped = dedupeTargets(targets);
      if (!deduped.length) return { kind: "none" };
      if (deduped.length > 1) return { kind: "ambiguous", candidates: deduped.length };
      return { kind: "found", targets: deduped, returnType: this.callReturnType(deduped, call) };
    };

    if (call.callKind === "new") {
      if (parsed.language === "kotlin" && !call.callee.includes(".")) {
        const bare = this.resolveBare(filePath, parsed, call.callee, callerTypeKey, callerExtEntry, call);
        // Only callables (factory functions) take priority over the class.
        if (bare.kind === "found" && bare.targets.some((t) => this.overloadEntries(t).length > 0)) {
          return finish(bare);
        }
      }
      const lookup = this.resolveType(filePath, call.callee, callerTypeKey);
      if (lookup.kind === "ambiguous") return lookup;
      if (lookup.kind === "none") return { kind: "none" };
      return {
        kind: "found",
        targets: [{ filePath: lookup.entry.filePath, key: lookup.entry.info.key, confidence: lookup.confidence }],
        returnType: lookup.entry.info.name,
      };
    }
    if (call.callKind === "this") {
      if (!callerTypeKey) return { kind: "none" };
      return {
        kind: "found",
        targets: [{ filePath, key: callerTypeKey, confidence: "same-file" }],
      };
    }
    if (call.callKind === "super") {
      if (!callerEntry) return { kind: "none" };
      const supers = this.resolvedSuperTypes(callerEntry);
      const target = supers.find((s) => isClassLike(s.info.kind)) ?? supers[0];
      if (!target) return { kind: "none" };
      return {
        kind: "found",
        targets: [{ filePath: target.filePath, key: target.info.key, confidence: "supertype" }],
      };
    }

    const andExtension = (
      lookup: MemberLookup,
      receiverEntry: TypeEntry | undefined,
      fallback?: EdgeConfidence,
    ): CallResolution => {
      if (parsed.language === "kotlin" && receiverEntry && (call.args || call.argCount !== undefined)) {
        if (lookup.kind === "found") {
          // Kotlin considers applicable extensions when no member overload fits
          // the argument list (a member with another arity does not shadow it).
          const hasCompatible = lookup.targets.some((t) => {
            const entries = this.overloadEntries(t);
            if (!entries.length) return true;
            return entries.some((e) => this.scoreOverload(e.method, call)?.compatible);
          });
          if (!hasCompatible) {
            const ext = this.findExtension(filePath, parsed, callerTypeKey, call.callee, receiverEntry);
            if (ext.kind === "ambiguous") return finish(ext, fallback);
            if (ext.kind === "found") {
              // A member name fallback is closer than an extension that also
              // cannot take the arguments (for example a typealias SAM type).
              const extFits = ext.targets.some((t) => {
                const entries = this.overloadEntries(t);
                if (!entries.length) return true;
                return entries.some((e) => this.scoreOverload(e.method, call)?.compatible);
              });
              if (extFits) return finish(ext, fallback);
            }
          }
        }
      }
      if (lookup.kind !== "none") return finish(lookup, fallback);
      if (!receiverEntry || parsed.language !== "kotlin") return { kind: "none" };
      return finish(this.findExtension(filePath, parsed, callerTypeKey, call.callee, receiverEntry), fallback);
    };

    if (!call.receiverKind) {
      const bare = this.resolveBare(filePath, parsed, call.callee, callerTypeKey, callerExtEntry, call);
      if (bare.kind !== "none") return finish(bare);
      if (parsed.language === "kotlin") {
        const implicit = this.resolveImplicitLambdaReceiver(
          filePath, parsed, call, callerTypeKey, callerEntry, callerExtEntry, depth,
        );
        if (implicit.kind !== "none") return implicit;
        if (/^[A-Z]/.test(call.callee)) {
          const t = this.resolveType(filePath, call.callee, callerTypeKey);
          if (t.kind === "ambiguous") return t;
          if (t.kind === "found") {
            return {
              kind: "found",
              targets: [{ filePath: t.entry.filePath, key: t.entry.info.key, confidence: t.confidence }],
            };
          }
        }
      }
      return { kind: "none" };
    }

    if (call.receiverKind === "this") {
      const baseEntry = callerExtEntry ?? callerEntry;
      if (!baseEntry) return { kind: "none" };
      const chain = this.applyChain(baseEntry, call.receiverMembers ?? [], false);
      if (chain.kind !== "found") return chain;
      const lookup = this.findMembers(chain.entry, call.callee, "instance", false);
      return andExtension(lookup, chain.entry, callerExtEntry ? "receiver-type" : "same-file");
    }

    if (call.receiverKind === "super") {
      if (!callerEntry) return { kind: "none" };
      return finish(
        this.findMethodInSuperTypes(
          callerEntry,
          call.callee,
          call.callKind === "reference" ? "any" : "instance",
          call.receiverRootType,
        ),
        "supertype",
      );
    }

    if (call.receiverKind === "expression" && call.receiverCall) {
      const inner = this.resolveCallRecord(filePath, parsed, call.receiverCall, callerTypeKey, callerEntry, callerExtEntry, depth + 1);
      if (inner.kind !== "found") return inner;
      if (!inner.returnType) return { kind: "none" };
      const t = this.resolveType(filePath, inner.returnType, callerTypeKey);
      if (t.kind !== "found") return t;
      const chain = this.applyChain(t.entry, call.receiverMembers ?? [], false);
      if (chain.kind !== "found") return chain;
      const lookup = this.findMembers(
        chain.entry,
        call.callee,
        call.callKind === "reference" ? "any" : "instance",
        false,
      );
      return andExtension(lookup, chain.entry, "receiver-type");
    }

    if (call.receiverKind === "type" || call.receiverKind === "value") {
      let rootTypeName: string | undefined = call.receiverRootType;
      if (!rootTypeName && call.receiverKind === "value") rootTypeName = call.receiverType;
      let rootIsType = call.receiverKind === "type";
      if (!rootTypeName && call.receiverKind === "value" && call.receiver) {
        const raw = call.receiver.trim();
        if (/^[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*$/.test(raw) && (raw.includes(".") || /^[A-Z]/.test(raw))) {
          rootTypeName = raw;
          rootIsType = true;
        }
      }
      if (!rootTypeName) return { kind: "none" };
      const typeLookup = this.resolveType(filePath, rootTypeName, callerTypeKey);
      if (typeLookup.kind !== "found") return typeLookup;
      const chain = this.applyChain(typeLookup.entry, call.receiverMembers ?? [], rootIsType);
      if (chain.kind !== "found") return chain;
      const mode: "instance" | "static" | "any" = chain.valueLike
        ? call.callKind === "reference" ? "any" : "instance"
        : call.callKind === "reference" ? "any" : "static";
      const lookup = this.findMembers(chain.entry, call.callee, mode, true);
      return andExtension(lookup, chain.entry, "receiver-type");
    }

    return { kind: "none" };
  }

  private resolveBare(
    filePath: string,
    parsed: ParsedFile,
    callee: string,
    callerTypeKey: string | undefined,
    callerExtEntry: TypeEntry | undefined,
    call?: ParsedCall,
  ): MemberLookup {
    // A member scope only shadows outer scopes when one of its overloads fits
    // the call; otherwise imported/package functions stay candidates.
    const memberFits = (lookup: MemberLookup): boolean => {
      if (!call || parsed.language !== "kotlin" || lookup.kind !== "found") return true;
      if (call.argCount === undefined && !call.args) return true;
      return lookup.targets.some((t) => {
        const entries = this.overloadEntries(t);
        if (!entries.length) return true;
        return entries.some((e) => this.scoreOverload(e.method, call)?.compatible);
      });
    };
    // Incompatible member scopes stay as a name-based fallback when no other
    // scope has an applicable function (for example Java SAM parameters).
    let memberFallback: MemberLookup | undefined;
    // 1. Implicit receivers: extension receiver, then enclosing types.
    if (callerExtEntry) {
      const r = this.findMembers(callerExtEntry, callee, "instance", false, new Set(), call);
      if (r.kind === "found") {
        const mapped: MemberLookup = {
          kind: "found",
          targets: r.targets.map((t) => ({ ...t, confidence: "receiver-type" as EdgeConfidence })),
          viaSuper: false,
        };
        if (memberFits(r)) return mapped;
        memberFallback ??= mapped;
      }
      if (r.kind === "ambiguous") return r;
      if (call) {
        const named = this.findMembers(callerExtEntry, callee, "instance", false);
        if (named.kind === "found") memberFallback ??= { kind: "found", targets: named.targets.map((t) => ({ ...t, confidence: "receiver-type" as EdgeConfidence })), viaSuper: false };
        else if (named.kind === "ambiguous") return named;
      }
    }
    let curKey = callerTypeKey;
    while (curKey) {
      const cur = this.typesByFile.get(filePath)?.get(curKey);
      if (!cur) break;
      const r = this.findMembers(cur, callee, "instance", false, new Set(), call);
      if (r.kind === "found") {
        const confidence: EdgeConfidence = r.viaSuper ? "supertype" : "same-file";
        const mapped: MemberLookup = { kind: "found", targets: r.targets.map((t) => ({ ...t, confidence })), viaSuper: r.viaSuper };
        if (memberFits(r)) return mapped;
        memberFallback ??= mapped;
      }
      if (r.kind === "ambiguous") return r;
      if (call) {
        const named = this.findMembers(cur, callee, "instance", false);
        if (named.kind === "found") {
          const confidence: EdgeConfidence = named.viaSuper ? "supertype" : "same-file";
          memberFallback ??= { kind: "found", targets: named.targets.map((t) => ({ ...t, confidence })), viaSuper: named.viaSuper };
        } else if (named.kind === "ambiguous") return named;
      }
      curKey = cur.info.enclosingKey;
    }

    const scope = this.importsByFile.get(filePath);
    const lang = parsed.language;
    // 2. Explicit imports.
    const explicitTargets: TargetRef[] = [];
    let explicitDecided = false;
    for (const single of scope?.singles ?? []) {
      if (single.isStatic) {
        const last = simpleTypeName(single.target);
        if (last !== callee) continue;
        explicitDecided = true;
        const typeFqn = single.target.slice(0, single.target.length - last.length - 1);
        const typeLookup = this.lookupFqn(typeFqn);
        if (typeLookup.kind === "found") {
          const member = this.findMembers(typeLookup.entry, callee, "static", true);
          if (member.kind === "found") {
            for (const t of member.targets) explicitTargets.push({ ...t, confidence: "exact" });
          } else if (member.kind === "ambiguous") {
            return member;
          }
        }
        continue;
      }
      if (single.local !== callee) continue;
      if (lang === "kotlin") {
        explicitDecided = true;
        const last = simpleTypeName(single.target);
        if (!last) continue;
        const pkgPart = single.target.slice(0, single.target.length - last.length - 1);
        const matching = dedupeFuncs(
          (this.funcsByPkgAndName.get(`${pkgPart}\0${last}`) ?? []).filter((f) => !f.method.isDeprecatedError),
        );
        const fnCandidates = matching.filter((f) => !f.method.isExtension);
        const extCount = matching.length - fnCandidates.length;
        if (extCount > 0 && fnCandidates.length > 0) {
          return { kind: "ambiguous", candidates: matching.length };
        }
        if (extCount > 0) {
          // Imported extension function: a bare call needs an implicit
          // receiver, which is not tracked.
          continue;
        }
        for (const fn of fnCandidates) {
          explicitTargets.push({ filePath: fn.filePath, key: fn.method.key, confidence: "exact" });
        }
        if (!fnCandidates.length) {
          const owner = this.lookupFqn(pkgPart);
          if (owner.kind === "found" && last !== callee) {
            // aliased import of a member
            const member = this.findMembers(owner.entry, last, "static", true);
            if (member.kind === "found") {
              for (const t of member.targets) explicitTargets.push({ ...t, confidence: "exact" });
            }
          } else if (owner.kind === "found") {
            const member = this.findMembers(owner.entry, last, "static", true);
            if (member.kind === "found") {
              for (const t of member.targets) explicitTargets.push({ ...t, confidence: "exact" });
            }
          }
          if (!explicitTargets.length) {
            const typeTarget = this.resolveImportTargetAsType(single.target, callee);
            if (typeTarget.kind === "found") {
              explicitTargets.push({ filePath: typeTarget.entry.filePath, key: typeTarget.entry.info.key, confidence: "exact" });
            } else if (typeTarget.kind === "ambiguous") {
              return typeTarget;
            }
          }
        }
      }
    }
    if (explicitTargets.length) {
      // Keep all overloads; overload selection runs before ambiguity is reported.
      return { kind: "found", targets: dedupeTargets(explicitTargets), viaSuper: false };
    }
    if (explicitDecided) return memberFallback ?? { kind: "none" };

    // 3. Top-level functions in the same package scope (all package files;
    // Kotlin top-level declarations from every file share one package scope).
    const pkg = parsed.packageName ?? "";
    const pkgAll = dedupeFuncs(
      (this.funcsByPkgAndName.get(`${pkg}\0${callee}`) ?? []).filter((f) => !f.method.isDeprecatedError),
    );
    const pkgFns = pkgAll.filter((f) => !f.method.isExtension);
    if (pkgAll.length > pkgFns.length) {
      if (pkgFns.length > 0) return { kind: "ambiguous", candidates: pkgAll.length };
      // Only extensions with this name exist in the package: the call needs
      // an implicit receiver (for example CoroutineScope.launch in a lambda).
      return { kind: "none" };
    }
    if (pkgFns.length >= 1) {
      return {
        kind: "found",
        targets: pkgFns.map((target) => ({
          filePath: target.filePath,
          key: target.method.key,
          confidence: (target.filePath === filePath ? "same-file" : "same-package") as EdgeConfidence,
        })),
        viaSuper: false,
      };
    }

    // 5. Wildcard imports (static members and Kotlin package functions).
    const wildTargets: TargetRef[] = [];
    let wildExtOnly = false;
    for (const w of scope?.wildcards ?? []) {
      if (w.isStatic) {
        const typeLookup = this.lookupFqn(w.target);
        if (typeLookup.kind === "found") {
          const member = this.findMembers(typeLookup.entry, callee, "static", true);
          if (member.kind === "found") {
            for (const t of member.targets) wildTargets.push({ ...t, confidence: "imported-file" });
          } else if (member.kind === "ambiguous") {
            return member;
          }
        }
        continue;
      }
      if (lang === "kotlin") {
        const matching = dedupeFuncs(
          (this.funcsByPkgAndName.get(`${w.target}\0${callee}`) ?? []).filter((f) => !f.method.isDeprecatedError),
        );
        const fnCandidates = matching.filter((f) => !f.method.isExtension);
        const extCount = matching.length - fnCandidates.length;
        if (extCount > 0 && fnCandidates.length > 0) {
          return { kind: "ambiguous", candidates: matching.length };
        }
        if (extCount > 0) {
          wildExtOnly = true;
        } else {
          for (const fn of fnCandidates) {
            wildTargets.push({ filePath: fn.filePath, key: fn.method.key, confidence: "imported-file" });
          }
        }
      }
      const typeLookup = this.lookupFqn(w.target);
      if (typeLookup.kind === "found") {
        const member = this.findMembers(typeLookup.entry, callee, "static", true);
        if (member.kind === "found") {
          for (const t of member.targets) wildTargets.push({ ...t, confidence: "imported-file" });
        } else if (member.kind === "ambiguous") {
          return member;
        }
      }
    }
    const dedupWild = dedupeTargets(wildTargets);
    if (dedupWild.length >= 1) return { kind: "found", targets: dedupWild, viaSuper: false };
    if (wildExtOnly) return memberFallback ?? { kind: "none" };

    // 6. Kotlin constructor call parsed as a bare call (alias import of a class).
    if (lang === "kotlin" && /^[A-Z]/.test(callee)) {
      const typeLookup = this.resolveType(filePath, callee, callerTypeKey);
      if (typeLookup.kind === "found") {
        return {
          kind: "found",
          targets: [{ filePath: typeLookup.entry.filePath, key: typeLookup.entry.info.key, confidence: typeLookup.confidence }],
          viaSuper: false,
        };
      }
      if (typeLookup.kind === "ambiguous") return typeLookup;
    }
    return memberFallback ?? { kind: "none" };
  }

  resolveAll(ctx: LangResolveContext): void {
    for (const file of ctx.files) {
      const parsed = file.parsed;
      if (!parsed.language || !parsed.calls) continue;
      const filePath = file.path;
      const fileNodeId = ctx.fileNodeId(filePath);
      if (!fileNodeId) continue;

      const methodByKey = new Map<string, { method: ParsedMethodInfo; filePath: string }>();
      for (const info of parsed.types ?? []) {
        for (const m of info.methods) methodByKey.set(m.key, { method: m, filePath });
      }
      for (const m of parsed.topLevelFunctions ?? []) methodByKey.set(m.key, { method: m, filePath });

      const extEntryCache = new Map<string, TypeEntry | undefined>();
      const getExtEntry = (key: string): TypeEntry | undefined => {
        if (extEntryCache.has(key)) return extEntryCache.get(key);
        const info = methodByKey.get(key)?.method;
        let entry: TypeEntry | undefined;
        if (info?.isExtension && info.extensionReceiver) {
          const r = this.resolveType(filePath, info.extensionReceiver, info.ownerKey);
          if (r.kind === "found") entry = r.entry;
        }
        extEntryCache.set(key, entry);
        return entry;
      };

      for (const call of parsed.calls) {
        const sourceId = call.caller ? ctx.nodeIdFor(filePath, call.caller) : fileNodeId;
        if (!sourceId) continue;
        const callerMethod = call.caller ? methodByKey.get(call.caller)?.method : undefined;
        let callerTypeKey = call.callerType ?? callerMethod?.ownerKey;
        if (!callerTypeKey && call.caller && this.typesByFile.get(filePath)?.has(call.caller)) {
          callerTypeKey = call.caller;
        }
        const callerEntry = callerTypeKey ? this.typesByFile.get(filePath)?.get(callerTypeKey) : undefined;
        const callerExtEntry = call.caller ? getExtEntry(call.caller) : undefined;
        const res = this.resolveCallRecord(filePath, parsed, call, callerTypeKey, callerEntry, callerExtEntry, 0);
        if (res.kind === "ambiguous") {
          ctx.addAmbiguous(filePath, call.callee, res.candidates);
          continue;
        }
        if (res.kind !== "found") continue;
        for (const target of res.targets) {
          const targetId = ctx.nodeIdFor(target.filePath, target.key);
          if (targetId) ctx.addEdge(sourceId, targetId, "CALLS", target.confidence);
        }
      }
    }

    // IMPORTS edges from real import statements.
    for (const file of ctx.files) {
      const parsed = file.parsed;
      if (!parsed.language || !parsed.calls) continue;
      const sourceFileId = ctx.fileNodeId(file.path);
      if (!sourceFileId) continue;
      const targets = new Set<string>();
      for (const detail of parsed.importDetails ?? []) {
        this.importTargetFiles(file.path, file.path, detail, targets, ctx.resolveImport);
      }
      for (const targetPath of targets) {
        if (targetPath === file.path) continue;
        const targetId = ctx.fileNodeId(targetPath);
        if (targetId) ctx.addEdge(sourceFileId, targetId, "IMPORTS");
      }
    }

    // EXTENDS / IMPLEMENTS and OVERRIDES edges between project types.
    for (const file of ctx.files) {
      const parsed = file.parsed;
      if (!parsed.language || !parsed.calls) continue;
      const fileTypes = this.typesByFile.get(file.path);
      if (!fileTypes) continue;
      for (const info of parsed.types ?? []) {
        const entry = fileTypes.get(info.key);
        if (!entry) continue;
        const sourceTypeId = ctx.nodeIdFor(file.path, info.key);
        if (!sourceTypeId) continue;
        for (const st of info.superTypes) {
          const r = this.resolveType(file.path, st.name, info.enclosingKey);
          if (r.kind !== "found") continue;
          const targetTypeId = ctx.nodeIdFor(r.entry.filePath, r.entry.info.key);
          if (!targetTypeId) continue;
          const kind: EdgeKind = isClassLike(r.entry.info.kind) ? "EXTENDS" : "IMPLEMENTS";
          ctx.addEdge(sourceTypeId, targetTypeId, kind);
        }
        for (const method of info.methods) {
          if (!method.isOverride || method.isExtension) continue;
          const sourceMethodId = ctx.nodeIdFor(file.path, method.key);
          if (!sourceMethodId) continue;
          const targetsRef = this.collectSuperMethodTargets(entry, method.name);
          for (const target of dedupeTargets(targetsRef)) {
            const targetMethodId = ctx.nodeIdFor(target.filePath, target.key);
            if (targetMethodId) ctx.addEdge(sourceMethodId, targetMethodId, "OVERRIDES");
          }
        }
      }
    }
  }

  private collectSuperMethodTargets(
    entry: TypeEntry,
    name: string,
    visited = new Set<string>(),
  ): TargetRef[] {
    const id = entryId(entry);
    if (visited.has(id)) return [];
    visited.add(id);
    const out: TargetRef[] = [];
    for (const sup of this.resolvedSuperTypes(entry)) {
      for (const m of sup.info.methods) {
        if (m.name === name && !m.isExtension) out.push({ filePath: sup.filePath, key: m.key });
      }
      out.push(...this.collectSuperMethodTargets(sup, name, visited));
    }
    return out;
  }

  private importTargetFiles(
    importerPath: string,
    importTargetPath: string,
    detail: ParsedImportDetail,
    targets: Set<string>,
    resolveImport: LangResolveContext["resolveImport"],
  ): void {
    const target = detail.target;
    const addType = (fq: string) => {
      const arr = this.typeFqns.get(fq);
      if (arr) {
        for (const entry of dedupeTypes(arr)) targets.add(entry.filePath);
      }
    };
    const addTypeAndMembers = (fq: string) => {
      const last = simpleTypeName(fq);
      if (!last) return;
      const pkg = fq.slice(0, fq.length - last.length - 1);
      for (const fn of this.funcsByPkgAndName.get(`${pkg}\0${last}`) ?? []) targets.add(fn.filePath);
      const alias = this.aliasByFqn.get(fq);
      if (alias) targets.add(alias.filePath);
    };
    const before = targets.size;
    if (detail.wildcard) {
      // Wildcard package imports cover a namespace, not one file. File-level
      // IMPORTS edges are only added when the target is a project type/object
      // (e.g. `import com.foo.Outer.*`); symbol use is already captured by
      // CALLS / EXTENDS / IMPLEMENTS edges.
      addType(target);
      const targetType = this.lookupFqn(target);
      if (targetType.kind === "found") {
        const companionKey = targetType.entry.info.companionKey;
        if (companionKey) {
          const comp = this.typesByFile.get(targetType.entry.filePath)?.get(companionKey);
          if (comp) targets.add(comp.filePath);
        }
      }
      return;
    }
    const last = simpleTypeName(target);
    if (detail.isStatic && last) {
      const prefix = target.slice(0, target.length - last.length - 1);
      addType(prefix);
      addType(target);
    } else {
      addType(target);
      addTypeAndMembers(target);
      if (last) {
        const prefix = target.slice(0, target.length - last.length - 1);
        addType(prefix);
      }
    }
    if (targets.size === before && importerPath !== importTargetPath) {
      const resolved = resolveImport(importTargetPath, target);
      if (resolved) targets.add(resolved);
    }
  }
}

/**
 * Resolves Java/Kotlin calls, imports, heritage and overrides using the
 * symbol information collected by the tree-sitter parsers. Emits edges via
 * the context; never guesses a target when the scope is ambiguous.
 */
export function resolveLanguageFiles(ctx: LangResolveContext): void {
  const index = new LangIndex(ctx.files);
  index.resolveAll(ctx);
}

export type { ParsedCall };
