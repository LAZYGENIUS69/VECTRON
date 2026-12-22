import { BUILTIN_TYPES, simpleTypeName } from "./lang-common.js";
import type {
  EdgeConfidence,
  EdgeKind,
  ParsedCall,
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
          this.funcByFileKey.set(`${file.path}\0${method.key}`, {
            filePath: file.path,
            parsed,
            method,
            pkg,
          });
        }
      }
      for (const method of parsed.topLevelFunctions ?? []) {
        const entry: FuncEntry = { filePath: file.path, parsed, method, pkg };
        this.funcByFileKey.set(`${file.path}\0${method.key}`, entry);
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
      return {
        kind: "found",
        targets: dedupeTargets(own.map((m) => ({ filePath: entry.filePath, key: m.key }))),
        viaSuper: false,
      };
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
      const r = this.findMembers(sup, name, mode, includeCompanion, visited);
      if (r.kind === "found") return { kind: "found", targets: r.targets, viaSuper: true };
      if (r.kind === "ambiguous") return r;
    }
    const collected: TargetRef[] = [];
    for (const sup of implGroup) {
      const r = this.findMembers(sup, name, mode, includeCompanion, visited);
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
      if (fns.length === 1) {
        return { kind: "found", targets: [{ filePath: fns[0].filePath, key: fns[0].method.key, confidence: "exact" }], viaSuper: false };
      }
      if (fns.length > 1) return { kind: "ambiguous", candidates: fns.length };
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
    if (sameFile.length === 1) {
      return { kind: "found", targets: [{ filePath: sameFile[0].filePath, key: sameFile[0].method.key, confidence: "same-file" }], viaSuper: false };
    }
    if (sameFile.length > 1) return { kind: "ambiguous", candidates: sameFile.length };
    // Same package.
    const pkgFns = dedupeFuncs(
      (this.funcsByPkgAndName.get(`${pkg}\0${callee}`) ?? []).filter(
        (f) =>
          f.method.isExtension &&
          !f.method.isDeprecatedError &&
          this.extMatches(receiverEntry, f.method.extensionReceiver),
      ),
    );
    if (pkgFns.length === 1) {
      return { kind: "found", targets: [{ filePath: pkgFns[0].filePath, key: pkgFns[0].method.key, confidence: "same-package" }], viaSuper: false };
    }
    if (pkgFns.length > 1) return { kind: "ambiguous", candidates: pkgFns.length };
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
    if (dedupWild.length === 1) return { kind: "found", targets: dedupWild, viaSuper: false };
    if (dedupWild.length > 1) return { kind: "ambiguous", candidates: dedupWild.length };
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

  private resolveBare(
    filePath: string,
    parsed: ParsedFile,
    callee: string,
    callerTypeKey: string | undefined,
    callerExtEntry: TypeEntry | undefined,
  ): MemberLookup {
    // 1. Implicit receivers: extension receiver, then enclosing types.
    if (callerExtEntry) {
      const r = this.findMembers(callerExtEntry, callee, "instance", false);
      if (r.kind === "found") {
        return { kind: "found", targets: r.targets.map((t) => ({ ...t, confidence: "receiver-type" as EdgeConfidence })), viaSuper: false };
      }
      if (r.kind === "ambiguous") return r;
    }
    let curKey = callerTypeKey;
    while (curKey) {
      const cur = this.typesByFile.get(filePath)?.get(curKey);
      if (!cur) break;
      const r = this.findMembers(cur, callee, "instance", false);
      if (r.kind === "found") {
        const confidence: EdgeConfidence = r.viaSuper ? "supertype" : "same-file";
        return { kind: "found", targets: r.targets.map((t) => ({ ...t, confidence })), viaSuper: r.viaSuper };
      }
      if (r.kind === "ambiguous") return r;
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
      const deduped = dedupeTargets(explicitTargets);
      if (deduped.length > 1) return { kind: "ambiguous", candidates: deduped.length };
      return { kind: "found", targets: deduped, viaSuper: false };
    }
    if (explicitDecided) return { kind: "none" };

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
    if (pkgFns.length === 1) {
      const target = pkgFns[0];
      return {
        kind: "found",
        targets: [{
          filePath: target.filePath,
          key: target.method.key,
          confidence: target.filePath === filePath ? "same-file" : "same-package",
        }],
        viaSuper: false,
      };
    }
    if (pkgFns.length > 1) return { kind: "ambiguous", candidates: pkgFns.length };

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
    if (dedupWild.length === 1) return { kind: "found", targets: dedupWild, viaSuper: false };
    if (dedupWild.length > 1) return { kind: "ambiguous", candidates: dedupWild.length };
    if (wildExtOnly) return { kind: "none" };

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
    return { kind: "none" };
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

        const emit = (targets: TargetRef[], fallbackConfidence?: EdgeConfidence) => {
          for (const target of targets) {
            const targetId = ctx.nodeIdFor(target.filePath, target.key);
            if (!targetId) continue;
            ctx.addEdge(sourceId, targetId, "CALLS", target.confidence ?? fallbackConfidence);
          }
        };
        const emitLookup = (lookup: MemberLookup, fallback?: EdgeConfidence) => {
          if (lookup.kind === "found") emit(lookup.targets, fallback);
          else if (lookup.kind === "ambiguous") ctx.addAmbiguous(filePath, call.callee, lookup.candidates);
        };

        if (call.callKind === "new") {
          if (parsed.language === "kotlin" && !call.callee.includes(".")) {
            // Kotlin factory functions can share the name of an interface
            // (Job(), Semaphore(), Channel()): resolve callables first.
            const bare = this.resolveBare(filePath, parsed, call.callee, callerTypeKey, callerExtEntry);
            if (bare.kind !== "none") {
              emitLookup(bare);
              continue;
            }
          }
          const lookup = this.resolveType(filePath, call.callee, callerTypeKey);
          if (lookup.kind === "found") {
            emit([{ filePath: lookup.entry.filePath, key: lookup.entry.info.key, confidence: lookup.confidence }]);
          } else if (lookup.kind === "ambiguous") {
            ctx.addAmbiguous(filePath, call.callee, lookup.candidates);
          }
          continue;
        }
        if (call.callKind === "this") {
          if (callerTypeKey) {
            const targetId = ctx.nodeIdFor(filePath, callerTypeKey);
            if (targetId) ctx.addEdge(sourceId, targetId, "CALLS", "same-file");
          }
          continue;
        }
        if (call.callKind === "super") {
          if (callerEntry) {
            const supers = this.resolvedSuperTypes(callerEntry);
            const target = supers.find((s) => isClassLike(s.info.kind)) ?? supers[0];
            if (target) {
              const targetId = ctx.nodeIdFor(target.filePath, target.info.key);
              if (targetId) ctx.addEdge(sourceId, targetId, "CALLS", "supertype");
            }
          }
          continue;
        }

        const andExtension = (
          lookup: MemberLookup,
          receiverEntry: TypeEntry | undefined,
          fallback?: EdgeConfidence,
        ): void => {
          if (lookup.kind !== "none") {
            emitLookup(lookup, fallback);
            return;
          }
          if (!receiverEntry || parsed.language !== "kotlin") return;
          const ext = this.findExtension(filePath, parsed, callerTypeKey, call.callee, receiverEntry);
          emitLookup(ext);
        };

        if (!call.receiverKind) {
          const lookup = this.resolveBare(filePath, parsed, call.callee, callerTypeKey, callerExtEntry);
          if (lookup.kind === "none" && parsed.language === "kotlin" && /^[A-Z]/.test(call.callee)) {
            const t = this.resolveType(filePath, call.callee, callerTypeKey);
            if (t.kind === "found") {
              emit([{ filePath: t.entry.filePath, key: t.entry.info.key, confidence: t.confidence }]);
            } else if (t.kind === "ambiguous") {
              ctx.addAmbiguous(filePath, call.callee, t.candidates);
            }
            continue;
          }
          emitLookup(lookup);
          continue;
        }

        if (call.receiverKind === "this") {
          let baseEntry = callerEntry;
          if (callerExtEntry) baseEntry = callerExtEntry;
          if (!baseEntry) continue;
          const chain = this.applyChain(baseEntry, call.receiverMembers ?? [], false);
          if (chain.kind === "ambiguous") {
            ctx.addAmbiguous(filePath, call.callee, chain.candidates);
            continue;
          }
          if (chain.kind === "none") continue;
          const mode = chain.valueLike ? "instance" : "instance";
          const lookup = this.findMembers(chain.entry, call.callee, mode, false);
          if (lookup.kind === "found") {
            const confidence: EdgeConfidence = lookup.viaSuper ? "supertype" : callerExtEntry ? "receiver-type" : "same-file";
            emit(lookup.targets, confidence);
          } else if (lookup.kind === "ambiguous") {
            ctx.addAmbiguous(filePath, call.callee, lookup.candidates);
          } else if (parsed.language === "kotlin") {
            emitLookup(this.findExtension(filePath, parsed, callerTypeKey, call.callee, chain.entry));
          }
          continue;
        }

        if (call.receiverKind === "super") {
          if (!callerEntry) continue;
          const supers = this.findMethodInSuperTypes(
            callerEntry,
            call.callee,
            call.callKind === "reference" ? "any" : "instance",
            call.receiverRootType,
          );
          emitLookup(supers, "supertype");
          continue;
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
          if (!rootTypeName) continue;
          const typeLookup = this.resolveType(filePath, rootTypeName, callerTypeKey);
          if (typeLookup.kind === "ambiguous") {
            ctx.addAmbiguous(filePath, call.callee, typeLookup.candidates);
            continue;
          }
          if (typeLookup.kind !== "found") continue;
          const chain = this.applyChain(typeLookup.entry, call.receiverMembers ?? [], rootIsType);
          if (chain.kind === "ambiguous") {
            ctx.addAmbiguous(filePath, call.callee, chain.candidates);
            continue;
          }
          if (chain.kind === "none") continue;
          const mode: "instance" | "static" | "any" =
            chain.valueLike ? (call.callKind === "reference" ? "any" : "instance")
              : call.callKind === "reference" ? "any" : "static";
          const lookup = this.findMembers(chain.entry, call.callee, mode, true);
          if (lookup.kind === "found") {
            const confidence: EdgeConfidence = lookup.viaSuper ? "supertype" : "receiver-type";
            emit(lookup.targets, confidence);
          } else if (lookup.kind === "ambiguous") {
            ctx.addAmbiguous(filePath, call.callee, lookup.candidates);
          } else {
            andExtension(lookup, chain.entry);
          }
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
