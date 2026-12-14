/**
 * 游戏脚本的源码检查和执行：script.ts 不写 import，拿到的是一段文本（文件，以后是运行器从服务端拉下来的），
 * 先解析、按白名单检查，再执行。
 *
 * 脚本里能用的东西只有：
 *   - 内置函数 script、tap、tapGuide、rule（rules.ts），不用 import，直接用
 *   - 内置对象 Math，以及 undefined、NaN、Infinity
 *   - 规则里拿到的 g（Game）、v（View）、s（状态）、hit
 *   - 自己在文件里声明的常量和箭头函数
 *
 * 白名单按语法节点来（下面的 check）：不在名单里的写法一律拒绝，包括 import、require、函数声明、class、new、this、
 * while / for 循环、try、throw、正则。取属性不能取 constructor、__proto__、prototype；a[i] 这种取下标，i 在运行时必须是数字。
 *
 * 这是检查，不是沙箱：防的是模型无意中写出不该有的东西（死循环、读文件、发请求），不保证挡得住存心绕过的代码。
 *
 * 这个文件不能依赖模型相关的代码（运行器要带着它走）。
 */
import { stripTypeScriptTypes } from "node:module";
import { parse, type Node } from "acorn";
import type { ScriptFn } from "./game.js";
import { rule, script, tap, tapGuide } from "./rules.js";

/** 脚本里直接能用的内置函数 */
const BUILTINS = { script, tap, tapGuide, rule } as const;
/** 脚本里直接能用的内置对象和值 */
const GLOBALS: Record<string, unknown> = { Math, undefined, NaN, Infinity };
/** 不能取的属性：从它们能摸到 Function 构造器、改原型 */
const BANNED_PROPS = new Set(["constructor", "__proto__", "prototype", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
/** 只能导出这两个名字 */
const EXPORTS = new Set(["default", "steps"]);

export interface SourceCheck {
  errors: string[];
  /** 脚本里出现的字符串字面量（规则名、模板名都在里面），给静态检查用 */
  strings: string[];
}

type N = Node & Record<string, any>;

/** 运行时检查下标：只能是整数（挡住用字符串当键去取 constructor 之类） */
function idx(i: unknown): number {
  if (typeof i !== "number" || !Number.isInteger(i)) throw new Error(`下标只能是整数，拿到的是 ${typeof i === "string" ? JSON.stringify(i) : String(i)}`);
  return i;
}

/** 去掉类型标注（位置不变）并解析；语法错误抛出带行号的 Error */
function parseSource(text: string, file: string): { js: string; ast: N } {
  let js: string;
  // stripTypeScriptTypes 每个进程会报一次"实验性功能"的警告，这里不让它刷到跑局的日志里
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (!String(w).includes("stripTypeScriptTypes")) (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    js = stripTypeScriptTypes(text, { mode: "strip" });
  } catch (err) {
    throw new Error(`${file}：${(err as Error).message}`);
  } finally {
    process.emitWarning = emit;
  }
  try {
    return { js, ast: parse(js, { ecmaVersion: 2023, sourceType: "module", locations: true }) as N };
  } catch (err) {
    throw new Error(`${file}：语法错误：${(err as Error).message}`);
  }
}

/**
 * 按白名单检查语法树。返回错误、字符串字面量，以及执行前要对源码做的替换（给下标包一层运行时检查、把 export 换成赋值）。
 */
function check(ast: N, file: string): SourceCheck & { edits: { at: number; del: number; ins: string }[]; exported: Set<string> } {
  const errors: string[] = [];
  const strings: string[] = [];
  const edits: { at: number; del: number; ins: string }[] = [];
  const exported = new Set<string>();
  const declared = new Set<string>();
  const refs: N[] = [];
  const bad = (n: N, msg: string) => errors.push(`${file}:${n.loc!.start.line}:${n.loc!.start.column + 1} ${msg}`);

  /** 声明一个名字（const / let、箭头函数的参数、解构） */
  const declare = (p: N | null): void => {
    if (!p) return;
    switch (p.type) {
      case "Identifier":
        if (p.name.startsWith("__")) bad(p, `名字不能以 __ 开头：${p.name}`);
        // 和内置的、宿主的全局同名：别处引用这个名字时分不清指的是谁，干脆不让起
        else if (p.name in BUILTINS || p.name in GLOBALS || p.name in globalThis) bad(p, `不能用这个名字（和内置的或系统的全局同名）：${p.name}`);
        else declared.add(p.name);
        return;
      case "ObjectPattern":
        for (const q of p.properties) {
          if (q.type === "RestElement") declare(q.argument);
          else {
            if (q.computed) bad(q, "解构不能用算出来的键");
            else if (BANNED_PROPS.has(q.key.name ?? q.key.value)) bad(q, `不能取属性 ${q.key.name ?? q.key.value}`);
            declare(q.value);
          }
        }
        return;
      case "ArrayPattern":
        for (const q of p.elements) declare(q);
        return;
      case "AssignmentPattern":
        declare(p.left);
        expr(p.right);
        return;
      case "RestElement":
        declare(p.argument);
        return;
      default:
        bad(p, `不支持这种声明写法（${p.type}）`);
    }
  };

  const each = (list: (N | null)[], fn: (n: N) => void) => {
    for (const n of list) if (n) fn(n);
  };

  /** 表达式 */
  const expr = (n: N | null): void => {
    if (!n) return;
    switch (n.type) {
      case "Identifier":
        refs.push(n);
        return;
      case "Literal":
        if (n.regex) bad(n, "不能用正则");
        else if (typeof n.value === "bigint") bad(n, "不能用 BigInt");
        else if (typeof n.value === "string") strings.push(n.value);
        return;
      case "TemplateLiteral":
        each(n.expressions, expr);
        return;
      case "ArrayExpression":
        each(n.elements, (e) => expr(e.type === "SpreadElement" ? e.argument : e));
        return;
      case "ObjectExpression":
        for (const p of n.properties) {
          if (p.type === "SpreadElement") {
            expr(p.argument);
            continue;
          }
          if (p.computed) bad(p, "对象的键不能是算出来的");
          else if (BANNED_PROPS.has(p.key.name ?? p.key.value)) bad(p, `不能用属性 ${p.key.name ?? p.key.value}`);
          if (p.kind !== "init" || p.method) bad(p, "对象里不能写 get / set / 方法，用箭头函数");
          else expr(p.value);
        }
        return;
      case "ArrowFunctionExpression":
        each(n.params, declare);
        if (n.body.type === "BlockStatement") stmt(n.body);
        else expr(n.body);
        return;
      case "CallExpression":
        expr(n.callee);
        each(n.arguments, (a) => expr(a.type === "SpreadElement" ? a.argument : a));
        return;
      case "MemberExpression":
        expr(n.object);
        if (n.computed) {
          expr(n.property);
          // a[i]：执行时包一层检查，i 必须是整数
          edits.push({ at: n.property.start, del: 0, ins: "__idx(" }, { at: n.property.end, del: 0, ins: ")" });
        } else if (n.property.type !== "Identifier") bad(n.property, "不能用私有属性");
        else if (BANNED_PROPS.has(n.property.name)) bad(n.property, `不能取属性 ${n.property.name}`);
        return;
      case "ChainExpression":
        expr(n.expression);
        return;
      case "UnaryExpression":
        if (n.operator === "delete") bad(n, "不能用 delete");
        expr(n.argument);
        return;
      case "UpdateExpression":
        expr(n.argument);
        return;
      case "BinaryExpression":
        if (n.operator === "in" || n.operator === "instanceof") bad(n, `不能用 ${n.operator}`);
        if (n.left.type === "PrivateIdentifier") bad(n.left, "不能用私有属性");
        else expr(n.left);
        expr(n.right);
        return;
      case "LogicalExpression":
        expr(n.left);
        expr(n.right);
        return;
      case "AssignmentExpression":
        if (n.left.type === "Identifier" || n.left.type === "MemberExpression") expr(n.left);
        else bad(n.left, "赋值的左边只能是变量或属性");
        expr(n.right);
        return;
      case "ConditionalExpression":
        expr(n.test);
        expr(n.consequent);
        expr(n.alternate);
        return;
      case "AwaitExpression":
        expr(n.argument);
        return;
      default:
        bad(n, `不允许的写法（${n.type}）`);
    }
  };

  /** 语句 */
  const stmt = (n: N | null): void => {
    if (!n) return;
    switch (n.type) {
      case "VariableDeclaration":
        if (n.kind === "var") bad(n, "用 const 或 let，不用 var");
        for (const d of n.declarations) {
          declare(d.id);
          expr(d.init);
        }
        return;
      case "ExpressionStatement":
        expr(n.expression);
        return;
      case "BlockStatement":
        each(n.body, stmt);
        return;
      case "IfStatement":
        expr(n.test);
        stmt(n.consequent);
        stmt(n.alternate);
        return;
      case "ReturnStatement":
        expr(n.argument);
        return;
      case "EmptyStatement":
        return;
      default:
        bad(n, `不允许的写法（${n.type}）`);
    }
  };

  for (const n of ast.body as N[]) {
    if (n.type === "ExportDefaultDeclaration") {
      if (exported.has("default")) bad(n, "export default 只能写一次");
      exported.add("default");
      expr(n.declaration);
      // export default X → __exports.default = X
      edits.push({ at: n.start, del: n.declaration.start - n.start, ins: "__exports.default = " });
    } else if (n.type === "ExportNamedDeclaration") {
      const names: string[] = n.declaration?.type === "VariableDeclaration" ? n.declaration.declarations.map((d: N) => d.id.name) : [];
      if (n.source || !n.declaration || names.some((x) => !x || !EXPORTS.has(x))) bad(n, "只能 export default，或者 export const steps = {…}");
      else {
        stmt(n.declaration);
        for (const x of names) exported.add(x);
        // export const steps = … → const steps = …（末尾再把它挂到 __exports 上）
        edits.push({ at: n.start, del: n.declaration.start - n.start, ins: "" });
      }
    } else if (n.type === "ImportDeclaration") bad(n, "脚本不能写 import：script、tap、tapGuide、rule 是内置的，直接用");
    else stmt(n);
  }

  for (const r of refs) {
    if (declared.has(r.name) || r.name in BUILTINS || r.name in GLOBALS) continue;
    bad(r, `不认识的名字：${r.name}（只能用内置的 ${[...Object.keys(BUILTINS), ...Object.keys(GLOBALS)].join("、")}，和文件里自己声明的）`);
  }
  if (!exported.size) errors.push(`${file} 没有导出脚本（export default script({…}) 或 export const steps = {…}）`);
  return { errors, strings, edits, exported };
}

/** 只检查，不执行（npm run g -- check、author / train 写完脚本后用） */
export function checkScriptSource(text: string, file: string): SourceCheck {
  try {
    const { errors, strings } = check(parseSource(text, file).ast, file);
    return { errors, strings };
  } catch (err) {
    return { errors: [(err as Error).message], strings: [] };
  }
}

/**
 * 检查并执行一段脚本源码，返回每个 step 的脚本函数。
 * 默认导出用于和目标同名的那一步（没写 steps 的目标只有这一步）。有不允许的写法就抛错，不执行。
 */
export function loadScriptSource(text: string, file: string, goalId: string): Map<string, ScriptFn> {
  const { js, ast } = parseSource(text, file);
  const c = check(ast, file);
  if (c.errors.length) throw new Error(`脚本没通过检查：\n  ${c.errors.join("\n  ")}`);
  let code = js;
  for (const e of c.edits.sort((a, b) => b.at - a.at || (a.del ? -1 : 1))) code = code.slice(0, e.at) + e.ins + code.slice(e.at + e.del);
  if (c.exported.has("steps")) code += "\n__exports.steps = steps;";
  const names = [...Object.keys(BUILTINS), ...Object.keys(GLOBALS).filter((k) => k !== "undefined" && k !== "NaN" && k !== "Infinity")];
  const values = names.map((k) => (k in BUILTINS ? BUILTINS[k as keyof typeof BUILTINS] : GLOBALS[k]));
  const exports: { default?: unknown; steps?: Record<string, unknown> } = {};
  try {
    new Function("__exports", "__idx", ...names, `"use strict";\n${code}`)(exports, idx, ...values);
  } catch (err) {
    throw new Error(`${file} 执行出错：${(err as Error).message}`);
  }
  const out = new Map<string, ScriptFn>();
  if (typeof exports.default === "function") out.set(goalId, exports.default as ScriptFn);
  for (const [id, fn] of Object.entries(exports.steps ?? {})) if (typeof fn === "function") out.set(id, fn as ScriptFn);
  if (!out.size) throw new Error(`${file} 没有导出脚本函数（export default script({…}) 或 export const steps = {…}）`);
  return out;
}
