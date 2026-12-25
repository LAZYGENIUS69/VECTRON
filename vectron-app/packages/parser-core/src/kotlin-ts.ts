import type { Node as SyntaxNode, Parser as WsParser } from "web-tree-sitter";
import { createEmptyLangParsedFile, normalizeTypeText, TypeEnv } from "./lang-common.js";
import type {
  ParsedCall,
  ParsedCallArg,
  ParsedCallKind,
  ParsedCallLambdaRef,
  ParsedFieldInfo,
  ParsedFile,
  ParsedHeritage,
  ParsedMethodInfo,
  ParsedNode,
  ParsedTypeInfo,
} from "./types.js";

const LOCAL_FN_SENTINEL = "\u0000local-fn";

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

function hasToken(node: SyntaxNode, token: string): boolean {
  for (const child of node.children) {
    if (child.type === token) return true;
  }
  const head = node.text.slice(0, 240);
  return new RegExp(`(^|\\s)${token}(\\s|$)`).test(head.split("\n")[0]);
}

function typeTextOf(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  return normalizeTypeText(node.text);
}

function firstTypeChild(node: SyntaxNode): SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (child.type === "user_type" || child.type === "nullable_type" || child.type === "function_type" || child.type === "parenthesized_type") {
      return child;
    }
  }
  return null;
}

function variableDeclInfo(node: SyntaxNode): { name?: string; declaredType?: string } {
  const nameNode = node.namedChildren.find((c) => c.type === "identifier");
  const typeNode = node.namedChildren.find((c) => c.type !== "identifier" && c.type !== "modifiers");
  return {
    name: nameNode?.text,
    declaredType: typeNode ? typeTextOf(typeNode) : undefined,
  };
}

interface KtPropertyWork {
  node: SyntaxNode;
  info: ParsedTypeInfo | null;
  value: SyntaxNode | null;
  delegate: SyntaxNode | null;
  getter: SyntaxNode | null;
  setter: SyntaxNode | null;
}

interface PendingField {
  owner: ParsedTypeInfo | null;
  name: string;
  declaredType?: string;
  value: SyntaxNode | null;
}

interface KtFunctionWork {
  node: SyntaxNode;
  key: string;
  info: ParsedTypeInfo | null;
}

interface KtTypeWork {
  info: ParsedTypeInfo;
  body: SyntaxNode | null;
  classParams: ParsedFieldInfo[];
  methods: KtFunctionWork[];
  properties: KtPropertyWork[];
  initBlocks: SyntaxNode[];
  secondaryCtors: SyntaxNode[];
  enumEntries: SyntaxNode[];
  isEnum: boolean;
}

interface ReceiverDesc {
  kind: "this" | "super" | "type" | "value" | "expression" | "call";
  rootType?: string;
  members: string[];
  isLocal?: boolean;
  explicitSuperType?: string;
  /** Set when the receiver is the result of another call (fluent chains). */
  call?: ParsedCall;
}

interface KtArg {
  expr: SyntaxNode;
  name?: string;
  isLambda: boolean;
}

interface KtCallShape {
  fn: SyntaxNode | null;
  args: KtArg[];
}

interface KtState {
  fileTypeNames: Set<string>;
  topLevelFunctionNames: Set<string>;
  topLevelFunctionReturns: Map<string, string>;
  calls: ParsedCall[];
  seenCallKeys: Set<string>;
}

function flattenKotlinCall(node: SyntaxNode): KtCallShape {
  let cur: SyntaxNode = node;
  const trailing: SyntaxNode[] = [];
  for (;;) {
    if (cur.type !== "call_expression") return { fn: null, args: [] };
    const kids = cur.namedChildren;
    const first = kids[0];
    const rest = kids.slice(1);
    if (
      first?.type === "call_expression" &&
      rest.length > 0 &&
      rest.every((r) => r.type === "annotated_lambda" || r.type === "lambda_literal")
    ) {
      trailing.push(...rest);
      cur = first;
      continue;
    }
    const args: KtArg[] = [];
    for (const child of rest) args.push(...parseKotlinArgChild(child));
    for (const t of trailing) args.push(...parseKotlinArgChild(t));
    return { fn: first ?? null, args };
  }
}

function parseKotlinArgChild(child: SyntaxNode): KtArg[] {
  if (child.type === "annotated_lambda" || child.type === "lambda_literal") {
    const lambda =
      child.type === "lambda_literal"
        ? child
        : child.namedChildren.find((c) => c.type === "lambda_literal") ?? child;
    return [{ expr: lambda, isLambda: true }];
  }
  if (child.type !== "value_arguments") return [];
  const out: KtArg[] = [];
  for (const arg of child.namedChildren) {
    if (arg.type !== "value_argument") continue;
    const named = arg.namedChildren;
    const hasEq = arg.children.some((c) => c.type === "=");
    if (hasEq && named.length >= 2 && named[0].type === "identifier") {
      const expr = named[named.length - 1];
      const isLambda = expr.type === "lambda_literal" || expr.type === "annotated_lambda";
      out.push({ expr: isLambda ? expr.namedChildren.find((c) => c.type === "lambda_literal") ?? expr : expr, name: named[0].text, isLambda });
    } else if (named.length) {
      const expr = named.find((c) => c.type !== "spread_operator") ?? named[0];
      const isLambda = expr.type === "lambda_literal" || expr.type === "annotated_lambda";
      out.push({ expr, isLambda });
    }
  }
  return out;
}

function inferKotlinArgType(expr: SyntaxNode, env: TypeEnv, state: KtState): string | undefined {
  switch (expr.type) {
    case "number_literal": {
      const text = expr.text.trim();
      if (/[lL]$/.test(text)) return "Long";
      if (/[fF]$/.test(text)) return "Float";
      if (/[.eE]/.test(text) && !/^0[xX]/.test(text)) return "Double";
      return "Int";
    }
    case "string_literal":
      return "String";
    case "character_literal":
      return "Char";
    case "boolean_literal":
      return "Boolean";
    case "null":
      return "Null";
    case "lambda_literal":
    case "annotated_lambda":
      return "Function";
    case "identifier": {
      const text = expr.text.trim();
      if (text === "true" || text === "false") return "Boolean";
      if (text === "null") return "Null";
      const found = env.lookup(text);
      return typeof found === "string" && found !== LOCAL_FN_SENTINEL ? found : undefined;
    }
    case "parenthesized_expression": {
      const inner = expr.namedChildren[0];
      return inner ? inferKotlinArgType(inner, env, state) : undefined;
    }
    case "call_expression":
      return inferKotlinExprType(expr, env, state);
    case "as_expression": {
      const t = expr.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
      return typeTextOf(t);
    }
    default:
      return undefined;
  }
}

function kotlinCallArgs(args: KtArg[], env: TypeEnv, state: KtState): ParsedCallArg[] {
  return args.map((arg) => ({
    name: arg.name,
    type: arg.isLambda ? "Function" : inferKotlinArgType(arg.expr, env, state),
    isLambda: arg.isLambda || undefined,
  }));
}

function describeKotlinExpr(node: SyntaxNode, env: TypeEnv, state: KtState): ReceiverDesc {
  switch (node.type) {
    case "this_expression":
      return { kind: "this", members: [] };
    case "super_expression": {
      const t = node.namedChildren[0];
      return { kind: "super", members: [], explicitSuperType: t ? normalizeTypeText(t.text) : undefined };
    }
    case "parenthesized_expression": {
      const inner = node.namedChildren[0];
      return inner ? describeKotlinExpr(inner, env, state) : { kind: "expression", members: [] };
    }
    case "as_expression": {
      const t = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
      const type = typeTextOf(t);
      if (type) return { kind: "value", rootType: type, members: [], isLocal: true };
      return { kind: "expression", members: [] };
    }
    case "object_literal": {
      const spec = node.namedChildren.find((c) => c.type === "delegation_specifiers");
      const firstType = spec?.namedChildren.find((c) => c.type === "delegation_specifier")?.namedChildren.find((c) => c.type === "user_type" || c.type === "constructor_invocation");
      const type = firstType ? normalizeTypeText(firstType.type === "constructor_invocation" ? firstType.namedChildren[0]?.text : firstType.text) : undefined;
      if (type) return { kind: "value", rootType: type, members: [], isLocal: true };
      return { kind: "expression", members: [] };
    }
    case "identifier": {
      const text = node.text.trim();
      if (!text) return { kind: "expression", members: [] };
      const found = env.lookup(text);
      if (typeof found === "string") return { kind: "value", rootType: found, members: [], isLocal: true };
      if (found === null) return { kind: "value", rootType: undefined, members: [], isLocal: true };
      if (/^[A-Z]/.test(text) || state.fileTypeNames.has(text)) {
        return { kind: "type", rootType: text, members: [] };
      }
      return { kind: "value", rootType: undefined, members: [], isLocal: false };
    }
    case "call_expression": {
      const call = buildKotlinCallRecord(node, env, state, null, undefined, "call");
      if (!call) return { kind: "expression", members: [] };
      return { kind: "call", members: [], call };
    }
    case "navigation_expression": {
      if (isReferenceNavigation(node)) return { kind: "expression", members: [] };
      const receiver = node.namedChildren[0];
      const member = node.namedChildren[node.namedChildren.length - 1];
      if (!receiver || !member || member === receiver) return { kind: "expression", members: [] };
      const base = describeKotlinExpr(receiver, env, state);
      if (base.kind === "expression") return { kind: "expression", members: [] };
      if (!member.text.trim()) return { kind: "expression", members: [] };
      return { ...base, members: [...base.members, member.text.trim()] };
    }
    default:
      return { kind: "expression", members: [] };
  }
}

function buildKotlinCallRecord(
  node: SyntaxNode,
  env: TypeEnv,
  state: KtState,
  caller: string | null,
  callerType: string | undefined,
  callKindOverride: ParsedCallKind,
): ParsedCall | null {
  const { fn, args } = flattenKotlinCall(node);
  if (!fn) return null;
  const callArgs = kotlinCallArgs(args, env, state);
  const argFields = {
    argCount: args.length,
    args: callArgs.length ? callArgs : undefined,
  };
  if (fn.type === "identifier") {
    const callee = fn.text.trim();
    if (!callee) return null;
    let callKind: ParsedCallKind = callKindOverride;
    if (callKindOverride === "call") {
      const isFileFn = state.topLevelFunctionNames.has(callee);
      if (!isFileFn && (state.fileTypeNames.has(callee) || /^[A-Z]/.test(callee))) callKind = "new";
    }
    return { caller, callerType, callee, callKind, line: lineOf(node), ...argFields };
  }
  if (fn.type === "navigation_expression" && !isReferenceNavigation(fn)) {
    const receiverNode = fn.namedChildren[0];
    const member = fn.namedChildren[fn.namedChildren.length - 1];
    if (!receiverNode || !member || member === receiverNode) return null;
    const callee = member.text.trim();
    if (!callee) return null;
    const desc = describeKotlinExpr(receiverNode, env, state);
    const base = { caller, callerType, callee, callKind: callKindOverride, line: lineOf(node), ...argFields };
    if (desc.kind === "this" || desc.kind === "super") {
      return {
        ...base,
        receiver: receiverNode.text,
        receiverKind: desc.kind,
        receiverMembers: desc.members.length ? desc.members : undefined,
      };
    }
    const rawReceiver = receiverNode.text.trim();
    const qualified = /^[A-Za-z_][\w$]*(?:\??\.[A-Za-z_][\w$]*)*$/.test(rawReceiver);
    if (desc.kind === "call") {
      return {
        ...base,
        receiver: rawReceiver,
        receiverKind: "expression",
        receiverCall: desc.call,
        receiverMembers: desc.members.length ? desc.members : undefined,
      };
    }
    const hasRoot = Boolean(desc.rootType) && desc.kind !== "expression";
    if (!hasRoot && !(desc.kind === "value" && qualified)) return null;
    return {
      ...base,
      receiver: rawReceiver,
      receiverKind: desc.kind,
      receiverType: desc.kind === "value" && desc.members.length === 0 ? desc.rootType : undefined,
      receiverRootType: desc.rootType,
      receiverMembers: desc.members.length ? desc.members : undefined,
      receiverRootIsLocal: desc.kind === "value" ? Boolean(desc.isLocal) : undefined,
      receiverRootIsType: desc.kind === "type" ? true : undefined,
    };
  }
  return null;
}

function isReferenceNavigation(node: SyntaxNode): boolean {
  for (const child of node.children) {
    if (child.type === "::") return true;
  }
  return false;
}

function inferKotlinExprType(node: SyntaxNode | null, env: TypeEnv, state: KtState): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "call_expression": {
      const fn = node.namedChildren[0];
      if (fn?.type === "identifier") {
        const name = fn.text.trim();
        if (env.lookup(name) !== undefined) return undefined;
        if (state.topLevelFunctionNames.has(name)) {
          if (!/^[A-Z]/.test(name)) return state.topLevelFunctionReturns.get(name);
        }
        // Constructor-like call: Foo() or same-file type.
        if (state.fileTypeNames.has(name) || /^[A-Z]/.test(name)) return name;
      }
      if (fn?.type === "navigation_expression" && !isReferenceNavigation(fn)) {
        const member = fn.namedChildren[fn.namedChildren.length - 1]?.text?.trim();
        if (member && /^[A-Z]/.test(member)) return member;
      }
      return undefined;
    }
    case "as_expression": {
      const t = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
      return typeTextOf(t);
    }
    case "identifier": {
      const found = env.lookup(node.text.trim());
      return typeof found === "string" && found !== LOCAL_FN_SENTINEL ? found : undefined;
    }
    case "parenthesized_expression": {
      const inner = node.namedChildren[0];
      return inner ? inferKotlinExprType(inner, env, state) : undefined;
    }
    case "object_literal": {
      const spec = node.namedChildren.find((c) => c.type === "delegation_specifiers");
      const first = spec?.namedChildren[0]?.namedChildren[0];
      if (!first) return undefined;
      if (first.type === "constructor_invocation") return normalizeTypeText(first.namedChildren[0]?.text);
      return normalizeTypeText(first.text);
    }
    default:
      return undefined;
  }
}

function functionTypeReceiver(typeNode: SyntaxNode | undefined): string | undefined {
  if (!typeNode || typeNode.type !== "function_type") return undefined;
  const kids = typeNode.children;
  const dotIdx = kids.findIndex((c) => c.type === ".");
  const paramsIdx = kids.findIndex((c) => c.type === "function_type_parameters");
  if (dotIdx === -1 || paramsIdx === -1 || dotIdx > paramsIdx) return undefined;
  const receiverNode = kids.find(
    (c) => c.type === "user_type" || c.type === "nullable_type" || c.type === "parenthesized_type",
  );
  return receiverNode ? normalizeTypeText(receiverNode.text) : undefined;
}

function parameterInfo(param: SyntaxNode): ParsedFieldInfo | null {
  const nameNode = param.namedChildren.find((c) => c.type === "identifier");
  if (!nameNode) return null;
  const typeNode = param.namedChildren.find(
    (c) => c.type === "user_type" || c.type === "nullable_type" || c.type === "function_type" || c.type === "parenthesized_type",
  );
  const isFunctionType = typeNode?.type === "function_type";
  const prefix = param.text.slice(0, Math.max(0, nameNode.startIndex - param.startIndex));
  const hasDefault = param.children.some((c) => c.type === "=");
  const isVararg = /\bvararg\b/.test(prefix);
  return {
    name: nameNode.text,
    type: typeNode ? typeTextOf(typeNode) : undefined,
    functionReceiver: functionTypeReceiver(typeNode),
    isFunctionType: isFunctionType || undefined,
    hasDefault: hasDefault || undefined,
    isVararg: isVararg || undefined,
  };
}

function parseParameterList(paramsNode: SyntaxNode | null): ParsedFieldInfo[] {
  const out: ParsedFieldInfo[] = [];
  if (!paramsNode) return out;
  const kids = paramsNode.children;
  for (let i = 0; i < kids.length; i += 1) {
    const param = kids[i];
    if (param.type !== "parameter") continue;
    const info = parameterInfo(param);
    if (!info) continue;
    if (!info.isVararg) {
      // `vararg` can be a sibling token before the parameter node.
      for (let k = i - 1; k >= 0 && kids[k].type !== "," && kids[k].type !== "("; k -= 1) {
        if (kids[k].text === "vararg") {
          info.isVararg = true;
          break;
        }
      }
    }
    // Default values are siblings of the parameter node: `param = expr`.
    let j = i + 1;
    if (kids[j]?.type === "=") {
      info.hasDefault = true;
      j += 1;
      while (j < kids.length && kids[j].type !== "," && kids[j].type !== ")") j += 1;
    }
    out.push(info);
  }
  return out;
}

function parseClassParams(paramsNode: SyntaxNode | null): { all: ParsedFieldInfo[]; properties: ParsedFieldInfo[] } {
  const all: ParsedFieldInfo[] = [];
  const properties: ParsedFieldInfo[] = [];
  if (!paramsNode) return { all, properties };
  for (const param of paramsNode.namedChildren) {
    if (param.type !== "class_parameter") continue;
    const nameNode = param.namedChildren.find((c) => c.type === "identifier");
    if (!nameNode) continue;
    const info = parameterInfo(param);
    if (!info) continue;
    all.push(info);
    const prefix = param.text.slice(0, Math.max(0, nameNode.startIndex - param.startIndex));
    if (/\b(val|var)\b/.test(prefix)) properties.push(info);
  }
  return { all, properties };
}

function findFunctionParts(node: SyntaxNode): {
  name?: string;
  paramsNode: SyntaxNode | null;
  params: ParsedFieldInfo[];
  extensionReceiver?: string;
  returnType?: string;
  modifiers: string;
  body: SyntaxNode | null;
} {
  const modifiers = node.namedChildren.find((c) => c.type === "modifiers")?.text ?? "";
  const paramsNode = node.namedChildren.find((c) => c.type === "function_value_parameters") ?? null;
  const nameField = node.childForFieldName("name");
  let nameNode: SyntaxNode | null = nameField;
  if (!nameNode) {
    for (const child of node.namedChildren) {
      if (child === paramsNode) break;
      if (child.type === "identifier") nameNode = child;
    }
  }
  let extensionReceiver: string | undefined;
  if (nameNode) {
    for (const child of node.namedChildren) {
      if (child.id === nameNode.id) break;
      if (child.type === "user_type" || child.type === "nullable_type" || child.type === "parenthesized_type") {
        extensionReceiver = typeTextOf(child);
      }
    }
  }
  let returnType: string | undefined;
  if (paramsNode) {
    let seenParams = false;
    for (const child of node.namedChildren) {
      if (child.id === paramsNode.id) {
        seenParams = true;
        continue;
      }
      if (seenParams && (child.type === "user_type" || child.type === "nullable_type" || child.type === "function_type" || child.type === "parenthesized_type")) {
        returnType = typeTextOf(child);
        break;
      }
    }
  }
  const body = node.namedChildren.find((c) => c.type === "function_body") ?? null;
  return {
    name: nameNode?.text,
    paramsNode,
    params: parseParameterList(paramsNode),
    extensionReceiver,
    returnType,
    modifiers,
    body,
  };
}

export function parseKotlinWithTreeSitter(
  filePath: string,
  content: string,
  parser: WsParser,
): ParsedFile {
  const parsed = createEmptyLangParsedFile(filePath, "kotlin");
  const warnings = parsed.warnings!;
  const usedKeys = new Set<string>();
  const funcKeyByScope = new Map<string, string>();
  const typeWorks: KtTypeWork[] = [];
  const topFunctions: KtFunctionWork[] = [];
  const topProperties: KtPropertyWork[] = [];
  const pendingFields: PendingField[] = [];
  const state: KtState = {
    fileTypeNames: new Set(),
    topLevelFunctionNames: new Set(),
    topLevelFunctionReturns: new Map(),
    calls: [],
    seenCallKeys: new Set(),
  };
  parsed.calls = state.calls;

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

  const functionKey = (scopeKey: string, name: string, extensionReceiver?: string): string => {
    const mapKey = `${scopeKey}\0${extensionReceiver ? `ext:${extensionReceiver}` : ""}\0${name}`;
    const existing = funcKeyByScope.get(mapKey);
    if (existing) return existing;
    const simpleReceiver = extensionReceiver
      ? extensionReceiver.slice(extensionReceiver.lastIndexOf(".") + 1)
      : "";
    const base = scopeKey ? `${scopeKey}.${name}` : simpleReceiver ? `${simpleReceiver}.${name}` : name;
    const key = uniqueKey(base);
    funcKeyByScope.set(mapKey, key);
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

    const parsePropertyNode = (
      node: SyntaxNode,
      info: ParsedTypeInfo | null,
      registerField: boolean,
    ): KtPropertyWork | null => {
      const vd = node.namedChildren.find((c) => c.type === "variable_declaration");
      if (!vd) {
        // Destructuring declaration: no single name.
        return null;
      }
      // Extension property has a receiver type before the variable declaration.
      let hasReceiver = false;
      for (const child of node.namedChildren) {
        if (child.id === vd.id) break;
        if (child.type === "user_type" || child.type === "nullable_type" || child.type === "parenthesized_type") hasReceiver = true;
      }
      const { name, declaredType } = variableDeclInfo(vd);
      const delegate = node.namedChildren.find((c) => c.type === "property_delegate") ?? null;
      const getter = node.namedChildren.find((c) => c.type === "getter") ?? null;
      const setter = node.namedChildren.find((c) => c.type === "setter") ?? null;
      const value = node.namedChildren.find(
        (c) =>
          c.id !== vd.id &&
          c.type !== "modifiers" &&
          c.type !== "property_delegate" &&
          c.type !== "getter" &&
          c.type !== "setter" &&
          c.type !== "user_type" &&
          c.type !== "nullable_type" &&
          c.type !== "parenthesized_type" &&
          c.type !== "type_parameters" &&
          c.type !== "multi_variable_declaration",
      ) ?? null;
      if (name && !hasReceiver && registerField) {
        pendingFields.push({ owner: info, name, declaredType, value });
      }
      return { node, info, value, delegate, getter, setter };
    };

    const addFunction = (
      node: SyntaxNode,
      owner: ParsedTypeInfo | null,
      isStaticOwner: boolean,
      workList: KtFunctionWork[],
    ): void => {
      const parts = findFunctionParts(node);
      if (!parts.name) return;
      const isExtension = Boolean(parts.extensionReceiver);
      const key = functionKey(owner ? owner.key : "", parts.name, parts.extensionReceiver);
      const isStatic = isStaticOwner || false;
      const isOverride = /\boverride\b/.test(parts.modifiers);
      const isDeprecatedError =
        /@Deprecated\s*\(/.test(parts.modifiers) && /DeprecationLevel\.ERROR/.test(parts.modifiers);
      const method: ParsedMethodInfo = {
        key,
        name: parts.name,
        ownerKey: owner?.key,
        returnType: parts.returnType,
        params: parts.params,
        isStatic: isStatic || undefined,
        isOverride: isOverride || undefined,
        isExtension: isExtension || undefined,
        extensionReceiver: parts.extensionReceiver,
        isDeprecatedError: isDeprecatedError || undefined,
      };
      if (owner) {
        owner.methods.push(method);
      } else {
        parsed.topLevelFunctions!.push(method);
        if (!isExtension) {
          state.topLevelFunctionNames.add(parts.name);
          if (parts.returnType && !state.topLevelFunctionReturns.has(parts.name)) {
            state.topLevelFunctionReturns.set(parts.name, parts.returnType);
          }
        }
      }
      addNode({
        name: parts.name,
        type: "kotlin_fun",
        edgeKind: "DEFINES",
        qualifiedName: key,
        ownerKey: owner?.key,
        returnType: parts.returnType,
        isStatic: isStatic || undefined,
        startLine: lineOf(node),
        endLine: node.endPosition.row + 1,
      });
      workList.push({ node, key, info: owner });
    };

    const processBody = (owner: ParsedTypeInfo, work: KtTypeWork, body: SyntaxNode, isStaticOwner: boolean): void => {
      for (const member of body.namedChildren) {
        switch (member.type) {
          case "function_declaration": {
            addFunction(member, owner, isStaticOwner, work.methods);
            break;
          }
          case "property_declaration": {
            const propWork = parsePropertyNode(member, owner, true);
            if (propWork) work.properties.push(propWork);
            break;
          }
          case "companion_object": {
            const comp = collectType(member, owner, true);
            if (comp) owner.companionKey = comp.info.key;
            break;
          }
          case "class_declaration":
          case "object_declaration": {
            collectType(member, owner, false);
            break;
          }
          case "enum_entry": {
            work.enumEntries.push(member);
            break;
          }
          case "anonymous_initializer": {
            work.initBlocks.push(member);
            break;
          }
          case "secondary_constructor": {
            work.secondaryCtors.push(member);
            break;
          }
          case "type_alias": {
            addTypeAlias(member);
            break;
          }
          default:
            break;
        }
      }
    };

    const addTypeAlias = (node: SyntaxNode): void => {
      const aliasNode = node.childForFieldName("type") ?? node.namedChildren.find((c) => c.type === "identifier");
      const targetNode = node.namedChildren.find((c) => c.type !== aliasNode?.type || c.id !== aliasNode?.id);
      const typeNode = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type" || c.type === "function_type");
      const name = aliasNode?.text;
      const target = typeTextOf(typeNode ?? targetNode);
      if (name && target) parsed.typeAliases!.push({ name, target });
    };

    const collectType = (
      node: SyntaxNode,
      owner: ParsedTypeInfo | null,
      isCompanion: boolean,
    ): KtTypeWork | null => {
      let kind: ParsedTypeInfo["kind"] = "class";
      let nodeType: "kotlin_class" | "java_interface" | "java_enum" | "kotlin_object" = "kotlin_class";
      let name: string | undefined;
      if (node.type === "companion_object") {
        kind = "object";
        nodeType = "kotlin_object";
        name = node.childForFieldName("name")?.text ?? node.namedChildren.find((c) => c.type === "identifier")?.text ?? "Companion";
      } else if (node.type === "object_declaration") {
        kind = "object";
        nodeType = "kotlin_object";
        name = node.childForFieldName("name")?.text ?? node.namedChildren.find((c) => c.type === "identifier")?.text;
      } else {
        const mods = node.namedChildren.find((c) => c.type === "modifiers")?.text ?? "";
        if (hasToken(node, "interface")) {
          kind = "interface";
          nodeType = "java_interface";
        } else if (/\benum\b/.test(mods) || hasToken(node, "enum")) {
          kind = "enum";
          nodeType = "java_enum";
        } else if (/\bannotation\b/.test(mods)) {
          kind = "annotation";
          nodeType = "java_interface";
        } else {
          kind = "class";
          nodeType = "kotlin_class";
        }
        name = node.childForFieldName("name")?.text;
        if (!name) {
          for (const child of node.namedChildren) {
            if (child.type === "identifier") {
              name = child.text;
              break;
            }
            if (child.type === "primary_constructor" || child.type === "type_parameters") continue;
            if (child.type === "class_body" || child.type === "enum_class_body") break;
          }
        }
      }
      if (!name) return null;
      const baseKey = owner ? `${owner.key}.${name}` : name;
      const key = uniqueKey(baseKey);
      const info: ParsedTypeInfo = {
        key,
        name,
        kind,
        enclosingKey: owner?.key,
        fields: [],
        methods: [],
        superTypes: [],
        isCompanion: isCompanion || undefined,
      };
      parsed.types!.push(info);
      state.fileTypeNames.add(name);
      if (owner && name) state.fileTypeNames.add(name);
      addNode({
        name,
        type: nodeType,
        edgeKind: "DEFINES",
        qualifiedName: key,
        startLine: lineOf(node),
        endLine: node.endPosition.row + 1,
      });
      const work: KtTypeWork = {
        info,
        body: null,
        classParams: [],
        methods: [],
        properties: [],
        initBlocks: [],
        secondaryCtors: [],
        enumEntries: [],
        isEnum: kind === "enum",
      };
      typeWorks.push(work);

      const primary = node.namedChildren.find((c) => c.type === "primary_constructor");
      const classParams = primary?.namedChildren.find((c) => c.type === "class_parameters") ?? null;
      const parsedParams = parseClassParams(classParams);
      work.classParams = parsedParams.all;
      for (const prop of parsedParams.properties) info.fields.push(prop);

      // Heritage.
      const superTypes: ParsedHeritage[] = [];
      const specs = node.namedChildren.find((c) => c.type === "delegation_specifiers");
      if (specs) {
        for (const spec of specs.namedChildren) {
          if (spec.type !== "delegation_specifier") continue;
          for (const entry of spec.namedChildren) {
            if (entry.type === "constructor_invocation") {
              const t = typeTextOf(entry.namedChildren.find((c) => c.type === "user_type"));
              if (t) superTypes.push({ name: t, relation: "extends" });
            } else if (entry.type === "explicit_delegation") {
              const t = typeTextOf(entry.namedChildren.find((c) => c.type === "user_type"));
              if (t) superTypes.push({ name: t, relation: "implements" });
            } else if (entry.type === "user_type" || entry.type === "nullable_type") {
              const t = typeTextOf(entry);
              if (t) superTypes.push({ name: t, relation: "implements" });
            }
          }
        }
      }
      info.superTypes = superTypes;

      const body = node.namedChildren.find((c) => c.type === "class_body" || c.type === "enum_class_body") ?? null;
      work.body = body;
      if (kind === "enum" && body) {
        for (const entry of body.namedChildren) {
          if (entry.type !== "enum_entry") continue;
          const entryName = entry.namedChildren.find((c) => c.type === "identifier")?.text;
          if (entryName) info.fields.push({ name: entryName, type: name });
        }
      }
      if (body) processBody(info, work, body, kind === "object");
      return work;
    };

    // ── Pass A: package, imports, declarations ─────────────────────────────
    for (const child of root.namedChildren) {
      if (child.type === "package_header") {
        const m = /^package\s+([\w.]+)/.exec(child.text.trim());
        if (m) parsed.packageName = m[1];
      } else if (child.type === "import") {
        const text = child.text.replace(/\s+/g, " ").trim();
        const m = /^import\s+([\w.]+?)(\.\*)?(?:\s+as\s+([A-Za-z_][\w]*))?\s*;?$/.exec(text);
        if (!m) continue;
        const target = m[1];
        const wildcard = Boolean(m[2]);
        const alias = m[3];
        parsed.importDetails!.push({ target, wildcard: wildcard || undefined, alias });
        if (!seenImports.has(target)) {
          seenImports.add(target);
          parsed.imports.push(target);
        }
      } else if (child.type === "type_alias") {
        addTypeAlias(child);
      } else if (child.type === "class_declaration" || child.type === "object_declaration") {
        collectType(child, null, false);
      } else if (child.type === "function_declaration") {
        addFunction(child, null, false, topFunctions);
      } else if (child.type === "property_declaration") {
        const propWork = parsePropertyNode(child, null, true);
        if (propWork) topProperties.push(propWork);
      }
    }

    // Resolve field/property types now that all type names and declarations exist.
    for (const pending of pendingFields) {
      const fieldEnv = new TypeEnv(pending.owner ? pending.owner.fields : parsed.topLevelFields!);
      const type = pending.declaredType ?? inferKotlinExprType(pending.value, fieldEnv, state);
      const field: ParsedFieldInfo = { name: pending.name, type };
      if (pending.owner) pending.owner.fields.push(field);
      else parsed.topLevelFields!.push(field);
    }

    // ── Pass B: walk bodies ────────────────────────────────────────────────
    const lambdaRefStack: ParsedCallLambdaRef[] = [];
    const addCall = (input: ParsedCall) => {
      const key = `${input.caller ?? ""}\0${input.callee}\0${input.callKind}\0${input.receiver ?? ""}\0${input.line ?? 0}`;
      if (state.seenCallKeys.has(key)) return;
      state.seenCallKeys.add(key);
      const call = lambdaRefStack.length && !input.lambdaRefs
        ? { ...input, lambdaRefs: [...lambdaRefStack] }
        : input;
      state.calls.push(call);
    };

    const emitBare = (
      callee: string,
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
      isReference: boolean,
    ): void => {
      if (!callee) return;
      if (env.lookup(callee) !== undefined) return;
      let callKind: ParsedCallKind = isReference ? "reference" : "call";
      if (!isReference) {
        const isFileFn = state.topLevelFunctionNames.has(callee);
        if (!isFileFn && (state.fileTypeNames.has(callee) || /^[A-Z]/.test(callee))) {
          callKind = "new";
        }
      }
      addCall({ caller, callerType, callee, callKind, line: lineOf(node) });
    };

    const emitMemberCall = (
      callee: string,
      receiverNode: SyntaxNode,
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
      callKind: ParsedCallKind,
      argFields?: { argCount?: number; args?: ParsedCallArg[] },
    ): ParsedCall | null => {
      if (!callee) return null;
      const desc = describeKotlinExpr(receiverNode, env, state);
      const base = { caller, callerType, callee, callKind, line: lineOf(node), ...argFields };
      if (desc.kind === "this" || desc.kind === "super") {
        const record: ParsedCall = {
          ...base,
          receiver: receiverNode.text,
          receiverKind: desc.kind,
          receiverMembers: desc.members.length ? desc.members : undefined,
        };
        addCall(record);
        return record;
      }
      const rawReceiver = receiverNode.text.trim();
      if (desc.kind === "call") {
        const record: ParsedCall = {
          ...base,
          receiver: rawReceiver,
          receiverKind: "expression",
          receiverCall: desc.call,
          receiverMembers: desc.members.length ? desc.members : undefined,
        };
        addCall(record);
        return record;
      }
      const qualified = /^[A-Za-z_][\w$]*(?:\??\.[A-Za-z_][\w$]*)*$/.test(rawReceiver);
      const hasRoot = Boolean(desc.rootType) && desc.kind !== "expression";
      if (!hasRoot && !(desc.kind === "value" && qualified)) return null;
      const record: ParsedCall = {
        ...base,
        receiver: rawReceiver,
        receiverKind: desc.kind,
        receiverType: desc.kind === "value" && desc.members.length === 0 ? desc.rootType : undefined,
        receiverRootType: desc.rootType,
        receiverMembers: desc.members.length ? desc.members : undefined,
        receiverRootIsLocal: desc.kind === "value" ? Boolean(desc.isLocal) : undefined,
        receiverRootIsType: desc.kind === "type" ? true : undefined,
      };
      addCall(record);
      return record;
    };

    const lambdaRefOf = (call: ParsedCall): ParsedCallLambdaRef => ({
      callee: call.callee,
      callKind: call.callKind,
      receiverKind: call.receiverKind,
      receiver: call.receiver,
      receiverType: call.receiverType,
      receiverRootType: call.receiverRootType,
      receiverMembers: call.receiverMembers,
      receiverRootIsLocal: call.receiverRootIsLocal,
      receiverRootIsType: call.receiverRootIsType,
      receiverCall: call.receiverCall,
      callerType: call.callerType,
      argCount: call.argCount,
      args: call.args,
    });

    const walkCallArgs = (
      args: KtArg[],
      record: ParsedCall | null,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ): void => {
      if (!args.length) return;
      const hasLambda = args.some((a) => a.isLambda);
      const ref = hasLambda && record ? lambdaRefOf(record) : null;
      for (const arg of args) {
        if (arg.isLambda) {
          if (ref) lambdaRefStack.push(ref);
          walk(arg.expr, caller, callerType, env);
          if (ref) lambdaRefStack.pop();
        } else {
          walk(arg.expr, caller, callerType, env);
        }
      }
    };

    const walkExprOnly = (
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ): void => {
      if (node.type === "identifier") return;
      if (node.type === "navigation_expression") {
        const receiver = node.namedChildren[0];
        if (receiver) walkExprOnly(receiver, caller, callerType, env);
        return;
      }
      if (node.type === "parenthesized_expression") {
        for (const child of node.namedChildren) walkExprOnly(child, caller, callerType, env);
        return;
      }
      walk(node, caller, callerType, env);
    };

    function walk(
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ): void {
      switch (node.type) {
        case "call_expression": {
          const { fn, args } = flattenKotlinCall(node);
          if (!fn) {
            for (const child of node.namedChildren) walk(child, caller, callerType, env);
            return;
          }
          let record: ParsedCall | null = null;
          const callee = fn.type === "identifier"
            ? fn.text.trim()
            : fn.type === "navigation_expression" && !isReferenceNavigation(fn)
              ? (fn.namedChildren[fn.namedChildren.length - 1]?.text?.trim() ?? "")
              : "";
          const callArgs = kotlinCallArgs(args, env, state);
          const argFields = {
            argCount: args.length,
            args: callArgs.length ? callArgs : undefined,
          };
          if (fn.type === "identifier") {
            const declared = callee ? env.lookup(callee) : undefined;
            if (callee && declared === undefined) {
              let callKind: ParsedCallKind = "call";
              const isFileFn = state.topLevelFunctionNames.has(callee);
              if (!isFileFn && (state.fileTypeNames.has(callee) || /^[A-Z]/.test(callee))) callKind = "new";
              record = { caller, callerType, callee, callKind, line: lineOf(node), ...argFields };
              addCall(record);
            }
          } else if (fn.type === "navigation_expression") {
            if (!isReferenceNavigation(fn)) {
              const receiver = fn.namedChildren[0];
              const member = fn.namedChildren[fn.namedChildren.length - 1];
              if (receiver && member && member !== receiver && callee) {
                record = emitMemberCall(callee, receiver, node, caller, callerType, env, "call", argFields);
                walk(receiver, caller, callerType, env);
              }
            } else {
              // (Foo::bar)() style: reference alone is handled by navigation_expression.
              walkNavigationReference(fn, caller, callerType, env);
            }
          } else if (fn.type === "call_expression") {
            walkExprOnly(fn, caller, callerType, env);
          }
          walkCallArgs(args, record, caller, callerType, env);
          return;
        }
        case "navigation_expression": {
          if (isReferenceNavigation(node)) {
            walkNavigationReference(node, caller, callerType, env);
            return;
          }
          const receiver = node.namedChildren[0];
          if (receiver) walk(receiver, caller, callerType, env);
          return;
        }
        case "callable_reference": {
          const nameNode = node.namedChildren.find((c) => c.type === "identifier");
          const callee = nameNode?.text;
          if (callee) emitBare(callee, node, caller, callerType, env, true);
          return;
        }
        case "infix_expression": {
          const kids = node.namedChildren;
          if (kids.length === 3 && kids[1].type === "identifier") {
            emitMemberCall(kids[1].text.trim(), kids[0], node, caller, callerType, env, "call");
            walk(kids[0], caller, callerType, env);
            walk(kids[2], caller, callerType, env);
            return;
          }
          for (const child of kids) walk(child, caller, callerType, env);
          return;
        }
        case "lambda_literal": {
          env.pushScope();
          const params = node.namedChildren.find((c) => c.type === "lambda_parameters");
          if (params) {
            for (const decl of params.namedChildren) {
              if (decl.type === "variable_declaration") {
                const info = variableDeclInfo(decl);
                if (info.name) env.declare(info.name, info.declaredType);
              } else if (decl.type === "multi_variable_declaration") {
                for (const inner of decl.namedChildren) {
                  const id = inner.type === "variable_declaration" ? variableDeclInfo(inner).name : inner.text;
                  if (id) env.declare(id, undefined);
                }
              } else if (decl.type === "identifier") {
                env.declare(decl.text, undefined);
              }
            }
          } else {
            env.declare("it", undefined);
          }
          for (const child of node.namedChildren) {
            if (child === params) continue;
            walk(child, caller, callerType, env);
          }
          env.popScope();
          return;
        }
        case "property_declaration": {
          const vd = node.namedChildren.find((c) => c.type === "variable_declaration");
          const multi = node.namedChildren.find((c) => c.type === "multi_variable_declaration");
          const delegate = node.namedChildren.find((c) => c.type === "property_delegate");
          const getter = node.namedChildren.find((c) => c.type === "getter");
          const setter = node.namedChildren.find((c) => c.type === "setter");
          const value = node.namedChildren.find(
            (c) =>
              c !== vd &&
              c !== multi &&
              c !== delegate &&
              c !== getter &&
              c !== setter &&
              c.type !== "modifiers" &&
              c.type !== "user_type" &&
              c.type !== "nullable_type" &&
              c.type !== "parenthesized_type" &&
              c.type !== "type_parameters",
          );
          if (vd) {
            const info = variableDeclInfo(vd);
            if (info.name) {
              const type = info.declaredType ?? inferKotlinExprType(value ?? null, env, state);
              env.declare(info.name, type && type !== LOCAL_FN_SENTINEL ? type : undefined);
            }
          } else if (multi) {
            for (const inner of multi.namedChildren) {
              const id = inner.type === "variable_declaration" ? variableDeclInfo(inner).name : inner.text;
              if (id) env.declare(id, undefined);
            }
          }
          if (value) walk(value, caller, callerType, env);
          if (delegate) walk(delegate, caller, callerType, env);
          if (getter) walk(getter, caller, callerType, env);
          if (setter) walk(setter, caller, callerType, env);
          return;
        }
        case "function_declaration": {
          // Local function or a method in an anonymous/local type body.
          const parts = findFunctionParts(node);
          env.pushScope();
          if (parts.name) env.declare(parts.name, LOCAL_FN_SENTINEL);
          for (const p of parts.params) env.declare(p.name, p.type);
          if (parts.paramsNode) {
            for (const child of parts.paramsNode.namedChildren) {
              if (child.type !== "parameter") walk(child, caller, callerType, env);
            }
          }
          if (parts.body) walk(parts.body, caller, callerType, env);
          env.popScope();
          return;
        }
        case "object_literal":
        case "class_declaration":
        case "object_declaration":
        case "companion_object": {
          env.pushScope();
          const body = node.namedChildren.find((c) => c.type === "class_body" || c.type === "enum_class_body");
          if (body) {
            for (const member of body.namedChildren) {
              if (member.type === "function_declaration") walk(member, caller, callerType, env);
              else if (member.type === "property_declaration") walk(member, caller, callerType, env);
              else if (member.type === "anonymous_initializer") walk(member, caller, callerType, env);
              else if (member.type === "secondary_constructor") walk(member, caller, callerType, env);
              else if (member.type === "class_declaration" || member.type === "object_declaration" || member.type === "companion_object") walk(member, caller, callerType, env);
              else if (member.type === "enum_entry") {
                for (const child of member.namedChildren) {
                  if (child.type === "identifier") continue;
                  if (child.type === "class_body") walk(child, caller, callerType, env);
                  else walk(child, caller, callerType, env);
                }
              } else walk(member, caller, callerType, env);
            }
          } else {
            for (const child of node.namedChildren) {
              if (child.type === "delegation_specifiers") walk(child, caller, callerType, env);
            }
          }
          env.popScope();
          return;
        }
        case "secondary_constructor": {
          env.pushScope();
          const paramsNode = node.namedChildren.find((c) => c.type === "function_value_parameters");
          for (const p of parseParameterList(paramsNode ?? null)) env.declare(p.name, p.type);
          for (const child of node.namedChildren) {
            if (child.type === "constructor_delegation_call") {
              walk(child, caller, callerType, env);
            } else if (child.type === "block" || child.type === "function_body") {
              walk(child, caller, callerType, env);
            } else if (child.type !== "function_value_parameters") {
              walk(child, caller, callerType, env);
            }
          }
          env.popScope();
          return;
        }
        case "anonymous_initializer": {
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
          return;
        }
        case "constructor_delegation_call": {
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
          return;
        }
        case "block": {
          env.pushScope();
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
          env.popScope();
          return;
        }
        case "function_body": {
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
          return;
        }
        case "for_statement": {
          env.pushScope();
          for (const child of node.namedChildren) {
            if (child.type === "variable_declaration") {
              const info = variableDeclInfo(child);
              if (info.name) env.declare(info.name, undefined);
            } else if (child.type === "multi_variable_declaration") {
              for (const inner of child.namedChildren) {
                const id = inner.type === "variable_declaration" ? variableDeclInfo(inner).name : inner.text;
                if (id) env.declare(id, undefined);
              }
            } else {
              walk(child, caller, callerType, env);
            }
          }
          env.popScope();
          return;
        }
        case "catch_block": {
          env.pushScope();
          const id = node.namedChildren.find((c) => c.type === "identifier");
          const typeNode = node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
          if (id) env.declare(id.text, typeNode ? typeTextOf(typeNode) : undefined);
          for (const child of node.namedChildren) {
            if (child === id || child === typeNode) continue;
            walk(child, caller, callerType, env);
          }
          env.popScope();
          return;
        }
        default: {
          for (const child of node.namedChildren) walk(child, caller, callerType, env);
        }
      }
    }

    function walkNavigationReference(
      node: SyntaxNode,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ): void {
      const receiverNode = node.namedChildren[0];
      const memberNode = node.namedChildren[node.namedChildren.length - 1];
      if (!receiverNode || !memberNode || memberNode === receiverNode) return;
      const callee = memberNode.text.trim();
      if (!callee) return;
      if (callee === "new") {
        const typeText = normalizeTypeText(receiverNode.text);
        if (typeText) addCall({ caller, callerType, callee: typeText, callKind: "new", line: lineOf(node) });
        return;
      }
      const desc = describeKotlinExpr(receiverNode, env, state);
      const receiverText = receiverNode.text.trim();
      const qualified = /^[A-Za-z_][\w$]*(?:\??\.[A-Za-z_][\w$]*)*$/.test(receiverText);
      if (desc.kind === "this" || desc.kind === "super") {
        addCall({
          caller,
          callerType,
          callee,
          callKind: "reference",
          line: lineOf(node),
          receiver: receiverText,
          receiverKind: desc.kind,
          receiverMembers: desc.members.length ? desc.members : undefined,
        });
        return;
      }
      if (desc.kind === "call") {
        addCall({
          caller,
          callerType,
          callee,
          callKind: "reference",
          line: lineOf(node),
          receiver: receiverText,
          receiverKind: "expression",
          receiverCall: desc.call,
          receiverMembers: desc.members.length ? desc.members : undefined,
        });
        return;
      }
      const hasRoot = Boolean(desc.rootType) && desc.kind !== "expression";
      if (!hasRoot && !(desc.kind === "value" && qualified)) return;
      addCall({
        caller,
        callerType,
        callee,
        callKind: "reference",
        line: lineOf(node),
        receiver: receiverText,
        receiverKind: desc.kind,
        receiverType: desc.kind === "value" && desc.members.length === 0 ? desc.rootType : undefined,
        receiverRootType: desc.rootType,
        receiverMembers: desc.members.length ? desc.members : undefined,
        receiverRootIsLocal: desc.kind === "value" ? Boolean(desc.isLocal) : undefined,
        receiverRootIsType: desc.kind === "type" ? true : undefined,
      });
    }

    const buildEnvForType = (info: ParsedTypeInfo): TypeEnv => {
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
      for (const field of info.fields) env.declare(field.name, field.type === info.name ? info.name : field.type);
      return env;
    };

    const declarePrimaryParams = (env: TypeEnv, params: ParsedFieldInfo[]) => {
      env.pushScope();
      for (const p of params) env.declare(p.name, p.type);
    };

    const walkPropertyWork = (
      work: KtPropertyWork,
      caller: string | null,
      callerType: string | undefined,
      env: TypeEnv,
    ) => {
      if (work.value) walk(work.value, caller, callerType, env);
      if (work.delegate) walk(work.delegate, caller, callerType, env);
      if (work.getter) walk(work.getter, caller, callerType, env);
      if (work.setter) walk(work.setter, caller, callerType, env);
    };

    const walkFunctionWork = (work: KtFunctionWork, env: TypeEnv) => {
      const parts = findFunctionParts(work.node);
      env.pushScope();
      for (const p of parts.params) env.declare(p.name, p.type);
      if (parts.paramsNode) {
        for (const child of parts.paramsNode.namedChildren) {
          if (child.type !== "parameter") walk(child, work.key, work.info?.key, env);
        }
      }
      if (parts.body) walk(parts.body, work.key, work.info?.key, env);
      env.popScope();
    };

    // Top-level property initializers (caller is the file node).
    const topEnv = new TypeEnv(parsed.topLevelFields ?? []);
    for (const work of topProperties) {
      walkPropertyWork(work, null, undefined, topEnv);
    }
    // Top-level functions.
    for (const work of topFunctions) {
      walkFunctionWork(work, topEnv);
    }

    for (const work of typeWorks) {
      const info = work.info;
      const env = buildEnvForType(info);
      declarePrimaryParams(env, work.classParams);
      for (const prop of work.properties) {
        walkPropertyWork(prop, info.key, info.key, env);
      }
      for (const block of work.initBlocks) {
        for (const child of block.namedChildren) walk(child, info.key, info.key, env);
      }
      for (const ctor of work.secondaryCtors) {
        env.pushScope();
        const paramsNode = ctor.namedChildren.find((c) => c.type === "function_value_parameters");
        for (const p of parseParameterList(paramsNode ?? null)) env.declare(p.name, p.type);
        for (const child of ctor.namedChildren) {
          if (child.type === "constructor_delegation_call") {
            const isSuper = /^super\b/.test(child.text.trim());
            addCall({
              caller: info.key,
              callerType: info.key,
              callee: isSuper ? "super" : "this",
              callKind: isSuper ? "super" : "this",
              line: lineOf(child),
            });
            for (const arg of child.namedChildren) walk(arg, info.key, info.key, env);
          } else if (child.type === "block") {
            walk(child, info.key, info.key, env);
          }
        }
        env.popScope();
      }
      for (const method of work.methods) {
        walkFunctionWork(method, env);
      }
      for (const entry of work.enumEntries) {
        for (const child of entry.namedChildren) {
          if (child.type === "identifier") continue;
          if (child.type === "class_body") {
            env.pushScope();
            for (const member of child.namedChildren) {
              if (member.type === "function_declaration") walk(member, info.key, info.key, env);
              else if (member.type === "property_declaration") walk(member, info.key, info.key, env);
              else walk(member, info.key, info.key, env);
            }
            env.popScope();
          } else {
            walk(child, info.key, info.key, env);
          }
        }
      }
    }

  } finally {
    tree.delete();
  }

  return parsed;
}
