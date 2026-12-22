import type { Node as SyntaxNode, Parser as WsParser } from "web-tree-sitter";
import { createEmptyLangParsedFile, normalizeTypeText, TypeEnv } from "./lang-common.js";
import type {
  ParsedCall,
  ParsedFieldInfo,
  ParsedFile,
  ParsedHeritage,
  ParsedMethodInfo,
  ParsedNode,
  ParsedTypeInfo,
  ParsedTypeKind,
} from "./types.js";

const TYPE_DECL_NODES = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
  "annotation_type_declaration",
]);

function lineOf(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

function firstErrorLine(root: SyntaxNode): number | undefined {
  const stack: SyntaxNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.isError || node.isMissing) return lineOf(node);
    if (node.hasError) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
    }
  }
  return undefined;
}

/** Direct member nodes of a Java type body, with enum wrapper nodes expanded. */
function memberNodes(body: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (const child of body.namedChildren) {
    if (child.type === "enum_body_declarations") {
      out.push(...child.namedChildren);
    } else {
      out.push(child);
    }
  }
  return out;
}

function heritageTypes(node: SyntaxNode | null): string[] {
  if (!node) return [];
  const out: string[] = [];
  const visit = (current: SyntaxNode) => {
    if (current.type === "type_identifier" || current.type === "scoped_type_identifier" || current.type === "generic_type") {
      const text = normalizeTypeText(current.text);
      if (text) out.push(text);
      return;
    }
    if (current.type === "type_arguments") return;
    for (const child of current.namedChildren) visit(child);
  };
  for (const child of node.namedChildren) visit(child);
  return out;
}

interface TypeWork {
  info: ParsedTypeInfo;
  node: SyntaxNode;
  body: SyntaxNode | null;
  fieldInits: SyntaxNode[];
  methods: { node: SyntaxNode; key: string }[];
  constructors: SyntaxNode[];
  initializers: SyntaxNode[];
  enumConstants: SyntaxNode[];
}

interface CallState {
  parsed: ParsedFile;
  seenCallKeys: Set<string>;
  addCall: (call: ParsedCall) => void;
}

interface ReceiverDesc {
  kind: "this" | "super" | "type" | "value" | "expression";
  rootType?: string;
  members: string[];
  isLocal?: boolean;
}

function describeIdentifier(text: string, env: TypeEnv): ReceiverDesc {
  const found = env.lookup(text);
  if (typeof found === "string") {
    return { kind: "value", rootType: found, members: [], isLocal: true };
  }
  if (found === null) {
    // Declared local/field but unknown type; it still shadows a type name.
    return { kind: "value", rootType: undefined, members: [], isLocal: true };
  }
  if (/^[A-Z][A-Za-z0-9_$]*$/.test(text) || text.includes(".")) {
    return { kind: "type", rootType: text, members: [] };
  }
  return { kind: "value", rootType: undefined, members: [], isLocal: false };
}

function describeJavaExpr(node: SyntaxNode, env: TypeEnv): ReceiverDesc {
  switch (node.type) {
    case "this":
      return { kind: "this", members: [] };
    case "super":
      return { kind: "super", members: [] };
    case "parenthesized_expression": {
      const inner = node.namedChildren[0];
      return inner ? describeJavaExpr(inner, env) : { kind: "expression", members: [] };
    }
    case "cast_expression": {
      const typeText = normalizeTypeText(node.childForFieldName("type")?.text);
      if (typeText) return { kind: "value", rootType: typeText, members: [], isLocal: true };
      return { kind: "expression", members: [] };
    }
    case "object_creation_expression": {
      const typeText = normalizeTypeText(node.childForFieldName("type")?.text);
      if (typeText) return { kind: "value", rootType: typeText, members: [], isLocal: true };
      return { kind: "expression", members: [] };
    }
    case "identifier": {
      const text = node.text.trim();
      if (!text) return { kind: "expression", members: [] };
      return describeIdentifier(text, env);
    }
    case "field_access": {
      const object = node.childForFieldName("object");
      const field = node.childForFieldName("field");
      if (!object || !field) return { kind: "expression", members: [] };
      const base = describeJavaExpr(object, env);
      const name = field.text.trim();
      if (base.kind === "expression" || base.kind === "value" && base.rootType === undefined) {
        return base.kind === "value" ? { ...base, members: [...base.members, name] } : { kind: "expression", members: [] };
      }
      if (!name) return { kind: "expression", members: [] };
      return { ...base, members: [...base.members, name] };
    }
    default:
      return { kind: "expression", members: [] };
  }
}

function inferValueType(value: SyntaxNode | null, env: TypeEnv): string | undefined {
  if (!value) return undefined;
  switch (value.type) {
    case "object_creation_expression":
      return normalizeTypeText(value.childForFieldName("type")?.text);
    case "cast_expression":
      return normalizeTypeText(value.childForFieldName("type")?.text);
    case "parenthesized_expression": {
      const inner = value.namedChildren[0];
      return inner ? inferValueType(inner, env) : undefined;
    }
    case "identifier": {
      const found = env.lookup(value.text.trim());
      return typeof found === "string" ? found : undefined;
    }
    case "field_access": {
      const object = value.childForFieldName("object");
      const field = value.childForFieldName("field");
      if (object?.type === "this" && field) {
        const found = env.lookup(field.text.trim());
        return typeof found === "string" ? found : undefined;
      }
      return undefined;
    }
    case "conditional_expression": {
      const a = inferValueType(value.namedChildren[1] ?? null, env);
      const b = inferValueType(value.namedChildren[2] ?? null, env);
      return a && a === b ? a : undefined;
    }
    default:
      return undefined;
  }
}

function methodModifiers(node: SyntaxNode): string {
  return node.childForFieldName("modifiers")?.text ?? node.namedChildren.find((c) => c.type === "modifiers")?.text ?? "";
}

export function parseJavaWithTreeSitter(
  filePath: string,
  content: string,
  parser: WsParser,
): ParsedFile {
  const parsed = createEmptyLangParsedFile(filePath, "java");
  const warnings = parsed.warnings!;
  const calls: ParsedCall[] = [];
  parsed.calls = calls;
  const typeWorks: TypeWork[] = [];
  const usedKeys = new Set<string>();
  const methodKeyByOwnerAndName = new Map<string, string>();

  const uniqueKey = (base: string): string => {
    if (!usedKeys.has(base)) {
      usedKeys.add(base);
      return base;
    }
    let i = 2;
    while (usedKeys.has(`${base}#${i}`)) i += 1;
    const key = `${base}#${i}`;
    usedKeys.add(key);
    return key;
  };

  const methodKey = (ownerKey: string | undefined, name: string): string => {
    const mapKey = `${ownerKey ?? ""}\0${name}`;
    const existing = methodKeyByOwnerAndName.get(mapKey);
    if (existing) return existing;
    const key = uniqueKey(ownerKey ? `${ownerKey}.${name}` : name);
    methodKeyByOwnerAndName.set(mapKey, key);
    return key;
  };

  const addNode = (node: ParsedNode) => {
    parsed.nodes.push(node);
  };

  const tree = parser.parse(content);
  if (!tree) {
    parsed.parsed = false;
    warnings.push({ code: "tree_sitter_parse_failed", message: "Tree-sitter returned no tree" });
    return parsed;
  }

  try {
    const root = tree.rootNode;
    if (root.hasError) {
      const line = firstErrorLine(root);
      warnings.push({
        code: "syntax_error",
        message: line ? `Syntax error near line ${line}; partial parse` : "Syntax error; partial parse",
        line,
      });
    }

    const seenImports = new Set<string>();

    const collectType = (node: SyntaxNode, owner: ParsedTypeInfo | undefined): void => {
      let kind: ParsedTypeKind = "class";
      let nodeType: "java_class" | "java_interface" | "java_enum" = "java_class";
      switch (node.type) {
        case "interface_declaration":
          kind = "interface";
          nodeType = "java_interface";
          break;
        case "enum_declaration":
          kind = "enum";
          nodeType = "java_enum";
          break;
        case "record_declaration":
          kind = "record";
          nodeType = "java_class";
          break;
        case "annotation_type_declaration":
          kind = "annotation";
          nodeType = "java_interface";
          break;
        default:
          kind = "class";
          nodeType = "java_class";
      }
      const name = node.childForFieldName("name")?.text ?? node.namedChildren.find((c) => c.type === "identifier")?.text;
      if (!name) return;
      const key = uniqueKey(owner ? `${owner.key}.${name}` : name);
      const info: ParsedTypeInfo = {
        key,
        name,
        kind,
        enclosingKey: owner?.key,
        fields: [],
        methods: [],
        superTypes: [],
      };
      parsed.types!.push(info);
      addNode({
        name,
        type: nodeType,
        edgeKind: "DEFINES",
        qualifiedName: key,
        startLine: lineOf(node),
        endLine: node.endPosition.row + 1,
      });

      const work: TypeWork = {
        info,
        node,
        body: node.childForFieldName("body"),
        fieldInits: [],
        methods: [],
        constructors: [],
        initializers: [],
        enumConstants: [],
      };
      typeWorks.push(work);

      const body = work.body;
      const members = body ? memberNodes(body) : [];

      // Record components are fields and implicit accessor methods.
      if (kind === "record") {
        const params = node.childForFieldName("parameters");
        if (params) {
          for (const param of params.namedChildren) {
            if (param.type !== "formal_parameter") continue;
            const pType = normalizeTypeText(param.childForFieldName("type")?.text);
            const pName = param.childForFieldName("name")?.text;
            if (!pName) continue;
            info.fields.push({ name: pName, type: pType });
            const accKey = methodKey(key, pName);
            info.methods.push({ key: accKey, name: pName, ownerKey: key, returnType: pType, params: [], isStatic: false });
            addNode({
              name: pName,
              type: "java_method",
              edgeKind: "DEFINES",
              qualifiedName: accKey,
              ownerKey: key,
              returnType: pType,
              startLine: lineOf(param),
              endLine: param.endPosition.row + 1,
            });
          }
        }
      }

      // Heritage.
      const superTypes: ParsedHeritage[] = [];
      const addHeritage = (types: string[], relation: "extends" | "implements") => {
        for (const t of types) superTypes.push({ name: t, relation });
        info.superTypes = superTypes;
      };
      if (node.type === "class_declaration") {
        addHeritage(heritageTypes(node.childForFieldName("superclass")), "extends");
        addHeritage(heritageTypes(node.childForFieldName("interfaces")), "implements");
      } else if (node.type === "interface_declaration") {
        const ext = node.namedChildren.find((c) => c.type === "extends_interfaces") ?? null;
        addHeritage(heritageTypes(ext), "extends");
      } else if (node.type === "record_declaration" || node.type === "enum_declaration") {
        addHeritage(heritageTypes(node.childForFieldName("interfaces")), "implements");
      }

      for (const member of members) {
        if (member.type === "field_declaration" || member.type === "constant_declaration") {
          const fType = normalizeTypeText(member.childForFieldName("type")?.text);
          const declarators = member.namedChildren.filter((c) => c.type === "variable_declarator");
          for (const declarator of declarators) {
            const fName = declarator.childForFieldName("name")?.text ?? declarator.namedChildren.find((c) => c.type === "identifier")?.text;
            if (!fName) continue;
            info.fields.push({ name: fName, type: fType });
            const value = declarator.childForFieldName("value");
            if (value) work.fieldInits.push(value);
          }
        } else if (member.type === "enum_constant") {
          const cName = member.childForFieldName("name")?.text ?? member.namedChildren.find((c) => c.type === "identifier")?.text;
          if (cName) {
            info.fields.push({ name: cName, type: name });
            work.enumConstants.push(member);
          }
        } else if (member.type === "method_declaration" || member.type === "annotation_type_element_declaration") {
          const mName = member.childForFieldName("name")?.text;
          if (!mName) continue;
          const modifiers = methodModifiers(member);
          const mKey = methodKey(key, mName);
          const returnType = normalizeTypeText(member.childForFieldName("type")?.text);
          const params: ParsedFieldInfo[] = [];
          const paramsNode = member.childForFieldName("parameters");
          if (paramsNode) {
            for (const p of paramsNode.namedChildren) {
              if (p.type !== "formal_parameter" && p.type !== "spread_parameter") continue;
              const pType = normalizeTypeText(p.childForFieldName("type")?.text);
              const pName = p.childForFieldName("name")?.text ?? p.namedChildren.find((c) => c.type === "variable_declarator")?.childForFieldName("name")?.text;
              if (pName) params.push({ name: pName, type: pType });
            }
          }
          const isStatic = /\bstatic\b/.test(modifiers);
          const isOverride = /@Override\b/.test(modifiers);
          info.methods.push({ key: mKey, name: mName, ownerKey: key, returnType, params, isStatic, isOverride });
          addNode({
            name: mName,
            type: "java_method",
            edgeKind: "DEFINES",
            qualifiedName: mKey,
            ownerKey: key,
            returnType,
            isStatic: isStatic || undefined,
            startLine: lineOf(member),
            endLine: member.endPosition.row + 1,
          });
          work.methods.push({ node: member, key: mKey });
        } else if (member.type === "constructor_declaration" || member.type === "compact_constructor_declaration") {
          work.constructors.push(member);
        } else if (member.type === "static_initializer" || member.type === "block") {
          work.initializers.push(member);
        }
      }

      // Nested types are direct members (possibly after enum_body_declarations).
      for (const member of members) {
        if (TYPE_DECL_NODES.has(member.type)) collectType(member, info);
      }
    };

    for (const child of root.namedChildren) {
      if (child.type === "package_declaration") {
        const pkg = child.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier")?.text;
        if (pkg) parsed.packageName = pkg.trim();
      } else if (child.type === "import_declaration") {
        const text = child.text.replace(/\s+/g, " ").trim();
        const m = /^import\s+(static\s+)?([\w.$]+?)(\.\*)?\s*;$/.exec(text);
        if (!m) continue;
        const isStatic = Boolean(m[1]);
        const target = m[2];
        const wildcard = Boolean(m[3]);
        parsed.importDetails!.push({
          target,
          wildcard: wildcard || undefined,
          isStatic: isStatic || undefined,
        });
        if (!seenImports.has(target)) {
          seenImports.add(target);
          parsed.imports.push(target);
        }
      } else if (TYPE_DECL_NODES.has(child.type)) {
        collectType(child, undefined);
      }
    }

    // ── Pass B: walk bodies and emit call records ───────────────────────────
    const seenCallKeys = new Set<string>();
    const state: CallState = {
      parsed,
      seenCallKeys,
      addCall: (call) => {
        const key = `${call.caller ?? ""}\0${call.callee}\0${call.callKind}\0${call.receiver ?? ""}\0${call.line ?? 0}`;
        if (seenCallKeys.has(key)) return;
        seenCallKeys.add(key);
        calls.push(call);
      },
    };

    const addCall = (call: ParsedCall) => state.addCall(call);

    const declareParams = (member: SyntaxNode, env: TypeEnv) => {
      const paramsNode = member.childForFieldName("parameters");
      if (!paramsNode) return;
      for (const p of paramsNode.namedChildren) {
        if (p.type === "formal_parameter") {
          const pType = normalizeTypeText(p.childForFieldName("type")?.text);
          const pName = p.childForFieldName("name")?.text;
          if (pName) env.declare(pName, pType === "var" ? undefined : pType);
        } else if (p.type === "spread_parameter") {
          const pType = normalizeTypeText(p.childForFieldName("type")?.text);
          const pName = p.namedChildren.find((c) => c.type === "variable_declarator")?.childForFieldName("name")?.text;
          if (pName) env.declare(pName, pType);
        } else if (p.type === "identifier") {
          env.declare(p.text, undefined);
        }
      }
    };

    const pushInvocation = (
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ) => {
      const nameNode = node.childForFieldName("name");
      const callee = nameNode?.text;
      if (!callee) return;
      const objectNode = node.childForFieldName("object");
      const base = { caller, callerType, callee, line: lineOf(node) };
      if (!objectNode) {
        addCall({ ...base, callKind: "call" });
        return;
      }
      const desc = describeJavaExpr(objectNode, env);
      if (desc.kind === "this" || desc.kind === "super") {
        addCall({
          ...base,
          callKind: "call",
          receiver: objectNode.text,
          receiverKind: desc.kind,
          receiverMembers: desc.members.length ? desc.members : undefined,
        });
        return;
      }
      if (desc.kind === "expression" || !desc.rootType) return;
      addCall({
        ...base,
        callKind: "call",
        receiver: objectNode.text,
        receiverKind: desc.kind,
        receiverType: desc.kind === "value" && desc.members.length === 0 ? desc.rootType : undefined,
        receiverRootType: desc.rootType,
        receiverMembers: desc.members.length ? desc.members : undefined,
        receiverRootIsLocal: desc.kind === "value" ? Boolean(desc.isLocal) : undefined,
        receiverRootIsType: desc.kind === "type" ? true : undefined,
      });
    };

    const walk = (
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ): void => {
      switch (node.type) {
        case "method_invocation": {
          pushInvocation(node, caller, callerType, env);
          const objectNode = node.childForFieldName("object");
          if (objectNode) walk(objectNode, caller, callerType, env);
          const args = node.childForFieldName("arguments");
          if (args) {
            for (const arg of args.namedChildren) walk(arg, caller, callerType, env);
          }
          return;
        }
        case "object_creation_expression": {
          const typeText = normalizeTypeText(node.childForFieldName("type")?.text);
          if (typeText) {
            addCall({ caller, callerType, callee: typeText, callKind: "new", line: lineOf(node) });
          }
          const args = node.childForFieldName("arguments");
          if (args) {
            for (const arg of args.namedChildren) walk(arg, caller, callerType, env);
          }
          const classBody = node.namedChildren.find((c) => c.type === "class_body");
          if (classBody) {
            env.pushScope();
            walkAnonymousBody(classBody, caller, callerType, env);
            env.popScope();
          }
          return;
        }
        case "explicit_constructor_invocation": {
          const isSuper = /^super\b/.test(node.text.trim());
          addCall({
            caller,
            callerType,
            callee: isSuper ? "super" : "this",
            callKind: isSuper ? "super" : "this",
            line: lineOf(node),
          });
          const args = node.childForFieldName("arguments");
          if (args) {
            for (const arg of args.namedChildren) walk(arg, caller, callerType, env);
          }
          return;
        }
        case "method_reference": {
          const raw = node.text;
          const sep = raw.indexOf("::");
          const lhsText = sep === -1 ? raw : raw.slice(0, sep).trim();
          const rhsText = sep === -1 ? "" : raw.slice(sep + 2).trim();
          if (rhsText === "new") {
            const typeText = normalizeTypeText(lhsText);
            if (typeText) {
              addCall({ caller, callerType, callee: typeText, callKind: "new", line: lineOf(node) });
            }
          } else if (rhsText) {
            const lhsNode = node.namedChildren[0];
            const desc = lhsNode ? describeJavaExpr(lhsNode, env) : { kind: "expression" as const, members: [] };
            const callee = rhsText.split("<")[0].trim();
            if (callee && (desc.kind === "this" || desc.kind === "super" || (desc.rootType && desc.kind !== "expression"))) {
              addCall({
                caller,
                callerType,
                callee,
                callKind: "reference",
                line: lineOf(node),
                receiver: lhsText,
                receiverKind: desc.kind,
                receiverType: desc.kind === "value" && desc.members.length === 0 ? desc.rootType : undefined,
                receiverRootType: desc.rootType,
                receiverMembers: desc.members.length ? desc.members : undefined,
                receiverRootIsLocal: desc.kind === "value" ? Boolean(desc.isLocal) : undefined,
                receiverRootIsType: desc.kind === "type" ? true : undefined,
              });
            }
          }
          const lhsNode = node.namedChildren[0];
          if (lhsNode && lhsNode.type !== "identifier" && lhsNode.type !== "type_identifier") {
            walk(lhsNode, caller, callerType, env);
          }
          return;
        }
        case "lambda_expression": {
          env.pushScope();
          const params = node.childForFieldName("parameters");
          if (params) {
            if (params.type === "identifier") {
              env.declare(params.text, undefined);
            } else {
              for (const p of params.namedChildren) {
                if (p.type === "identifier") env.declare(p.text, undefined);
                else if (p.type === "formal_parameter") {
                  const pName = p.childForFieldName("name")?.text;
                  const pType = normalizeTypeText(p.childForFieldName("type")?.text);
                  if (pName) env.declare(pName, pType);
                }
              }
            }
          }
          const body = node.childForFieldName("body");
          if (body) walk(body, caller, callerType, env);
          env.popScope();
          return;
        }
        case "local_variable_declaration": {
          const declaredRaw = normalizeTypeText(node.childForFieldName("type")?.text);
          const declared = declaredRaw && declaredRaw !== "var" ? declaredRaw : undefined;
          for (const declarator of node.namedChildren) {
            if (declarator.type !== "variable_declarator") continue;
            const name = declarator.childForFieldName("name")?.text;
            const value = declarator.childForFieldName("value");
            const type = declared ?? inferValueType(value, env);
            if (name) env.declare(name, type);
            if (value) walk(value, caller, callerType, env);
          }
          return;
        }
        case "enhanced_for_statement": {
          env.pushScope();
          const value = node.childForFieldName("value");
          if (value) walk(value, caller, callerType, env);
          const declaredType = normalizeTypeText(node.childForFieldName("type")?.text);
          const name = node.childForFieldName("name")?.text;
          if (name) env.declare(name, declaredType);
          const body = node.childForFieldName("body");
          if (body) walk(body, caller, callerType, env);
          env.popScope();
          return;
        }
        case "catch_clause": {
          env.pushScope();
          for (const child of node.namedChildren) {
            if (child.type === "catch_formal_parameter") {
              const pType = normalizeTypeText(child.childForFieldName("type")?.text);
              const pName = child.childForFieldName("name")?.text;
              if (pName) env.declare(pName, pType);
            } else {
              walk(child, caller, callerType, env);
            }
          }
          env.popScope();
          return;
        }
        case "resource": {
          const pType = normalizeTypeText(node.childForFieldName("type")?.text);
          const pName = node.childForFieldName("name")?.text;
          if (pName) env.declare(pName, pType === "var" ? inferValueType(node.childForFieldName("value"), env) : pType);
          const value = node.childForFieldName("value");
          if (value) walk(value, caller, callerType, env);
          return;
        }
        case "block":
        case "constructor_body": {
          env.pushScope();
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
          env.popScope();
          return;
        }
        case "method_declaration":
        case "constructor_declaration":
        case "compact_constructor_declaration": {
          // Methods in anonymous/local classes: calls belong to the enclosing
          // named caller, but parameters must still shadow fields.
          env.pushScope();
          declareParams(node, env);
          const body = node.childForFieldName("body");
          if (body) walk(body, caller, callerType, env);
          env.popScope();
          return;
        }
        case "field_declaration":
        case "constant_declaration": {
          for (const declarator of node.namedChildren) {
            if (declarator.type !== "variable_declarator") continue;
            const value = declarator.childForFieldName("value");
            if (value) walk(value, caller, callerType, env);
          }
          return;
        }
        case "class_declaration":
        case "interface_declaration":
        case "enum_declaration":
        case "record_declaration":
        case "annotation_type_declaration": {
          // Local or member type reached while walking a body.
          const body = node.childForFieldName("body");
          if (body) {
            env.pushScope();
            walkAnonymousBody(body, caller, callerType, env);
            env.popScope();
          }
          return;
        }
        default: {
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
        }
      }
    };

    function walkAnonymousBody(
      body: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ): void {
      for (const member of memberNodes(body)) {
        if (member.type === "method_declaration" || member.type === "constructor_declaration" || member.type === "compact_constructor_declaration") {
          walk(member, caller, callerType, env);
        } else if (member.type === "field_declaration" || member.type === "constant_declaration") {
          for (const declarator of member.namedChildren) {
            if (declarator.type !== "variable_declarator") continue;
            const value = declarator.childForFieldName("value");
            if (value) walk(value, caller, callerType, env);
          }
        } else if (member.type === "static_initializer") {
          const block = member.namedChildren.find((c) => c.type === "block");
          if (block) walk(block, caller, callerType, env);
        } else if (member.type === "enum_constant") {
          for (const child of member.namedChildren) {
            if (child.type === "identifier") continue;
            if (child.type === "class_body") {
              env.pushScope();
              walkAnonymousBody(child, caller, callerType, env);
              env.popScope();
            } else {
              walk(child, caller, callerType, env);
            }
          }
        } else if (member.type === "enum_body_declarations" || member.type === "class_body") {
          walkAnonymousBody(member, caller, callerType, env);
        } else if (TYPE_DECL_NODES.has(member.type)) {
          walk(member, caller, callerType, env);
        } else if (member.type === "block") {
          walk(member, caller, callerType, env);
        } else {
          walk(member, caller, callerType, env);
        }
      }
    }

    for (const work of typeWorks) {
      const info = work.info;
      // Outer type chain fields first so an inner class sees outer fields.
      const chain: ParsedTypeInfo[] = [];
      let currentOwner = info.enclosingKey;
      while (currentOwner) {
        const ownerInfo = parsed.types!.find((t) => t.key === currentOwner);
        if (!ownerInfo) break;
        chain.unshift(ownerInfo);
        currentOwner = ownerInfo.enclosingKey;
      }
      const env = new TypeEnv();
      for (const outer of chain) {
        for (const field of outer.fields) env.declare(field.name, field.type);
      }
      for (const field of info.fields) env.declare(field.name, field.type);

      for (const init of work.fieldInits) {
        walk(init, info.key, info.key, env);
      }
      for (const initializer of work.initializers) {
        const block = initializer.type === "static_initializer"
          ? initializer.namedChildren.find((c) => c.type === "block") ?? initializer
          : initializer;
        walk(block, info.key, info.key, env);
      }
      for (const ctor of work.constructors) {
        env.pushScope();
        declareParams(ctor, env);
        const body = ctor.childForFieldName("body");
        if (body) walk(body, info.key, info.key, env);
        env.popScope();
      }
      for (const method of work.methods) {
        env.pushScope();
        declareParams(method.node, env);
        const body = method.node.childForFieldName("body");
        if (body) walk(body, method.key, info.key, env);
        env.popScope();
      }
      for (const constant of work.enumConstants) {
        const classBody = constant.namedChildren.find((c) => c.type === "class_body");
        for (const child of constant.namedChildren) {
          if (child.type === "identifier" || child.type === "class_body") continue;
          walk(child, info.key, info.key, env);
        }
        if (classBody) {
          env.pushScope();
          walkAnonymousBody(classBody, info.key, info.key, env);
          env.popScope();
        }
      }
    }

  } finally {
    tree.delete();
  }

  return parsed;
}
