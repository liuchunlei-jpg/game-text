/**
 * 工具循环：给模型系统提示词、开头的消息和一组工具（我们自己写的函数，没有 shell），模型调工具、我们执行、把结果交回去，
 * 直到模型不再调工具。模型说做完了，再跑程序的检查（check）；不通过就把检查结果追加给模型接着改，最多 maxChecks 次。
 *
 * - 对话只往后追加，不改历史（Claude Opus 5.5 的 thinking 块要原样交回）
 * - 流式请求（输出长、工具输入里有整份脚本）；Anthropic 后端给工具开 eager_input_streaming，所以工具输入自己用 zod 校验
 * - 到轮数、花费上限就停；会话记录（图片换成占位）每轮写到 transcript 文件
 * - 模型不知道自己还剩多少轮，弱一点的模型会一直查到上限：开头告诉它总轮数，快到上限时（还剩 8、3 轮）提醒收尾；
 *   和以前一模一样的工具调用、结果也一样时提醒它别重复查
 * - 上下文瘦身（只对 DeepSeek）：每轮都要重发整段对话，花费主要在这上面。每隔 SLIM_EVERY 轮，把 SLIM_KEEP 轮之前的图片换成一句话、
 *   过时的工具结果（latestOnly 的工具后来又调过）省掉；发给模型的是瘦身后的副本，会话记录里还是全的。
 *   隔几轮才做一次是为了让前缀在这几轮里不变（接口按前缀缓存）。旧的 thinking 块不用管：实测 DeepSeek 不计它们的 token
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlockParam,
  BetaImageBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaTool,
  BetaToolResultBlockParam,
  BetaToolUseBlock,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { addUsage, emptyUsage, type Llm, type Usage } from "./client.js";

export type ToolOutput = string | Array<BetaTextBlockParam | BetaImageBlockParam>;

export interface AgentTool {
  name: string;
  description: string;
  input: z.ZodObject;
  run(input: any): Promise<ToolOutput>;
  /** 结果是"现在的状态"（检查、空跑、清单）：后面再调一次，前面那次的结果就过时了，瘦身时省掉 */
  latestOnly?: boolean;
}

/** 定义工具：input 的类型从 zod schema 推出来 */
export function tool<T extends z.ZodObject>(def: { name: string; description: string; input: T; run: (input: z.infer<T>) => Promise<ToolOutput>; latestOnly?: boolean }): AgentTool {
  return def;
}

export const text = (t: string): BetaTextBlockParam => ({ type: "text", text: t });

export const image = (data: Buffer, mediaType: "image/png" | "image/jpeg" = "image/png"): BetaImageBlockParam => ({
  type: "image",
  source: { type: "base64", media_type: mediaType, data: data.toString("base64") },
});

export interface CheckResult {
  ok: boolean;
  /** 给模型看的检查结果 */
  report: string;
}

export interface RunOptions {
  llm: Llm;
  system: string;
  prompt: string | BetaContentBlockParam[];
  /** 给函数时每轮请求前重新取：能用的工具随进度变（比如先只给"诊断"，诊断完再按结论给修的工具） */
  tools: AgentTool[] | (() => AgentTool[]);
  /** 最多几次请求 */
  maxTurns: number;
  /** 花费上限（美元）：超了就停 */
  maxCostUsd: number;
  /** 会话记录写到这里（JSON） */
  transcript: string;
  /** 模型说做完了时跑的检查 */
  check?: () => Promise<CheckResult>;
  /** 检查不通过时最多让模型再改几次 */
  maxChecks?: number;
  /** 每轮请求前调用；返回停止原因就停下（比如连续几轮没有改文件） */
  stopReason?: (turn: number) => string | null | Promise<string | null>;
  /** 每轮请求前调用（在 stopReason 之后）；返回的话附在这一轮发给模型的消息后面（比如"程序验收现在已经通过"） */
  note?: (turn: number) => string | null | Promise<string | null>;
  log?: (line: string) => void;
}

export interface RunResult {
  ok: boolean;
  /** 怎么结束的 */
  reason: string;
  turns: number;
  usage: Usage;
  /** 模型最后说的话 */
  finalText: string;
  check: CheckResult | null;
}

const MAX_TOKENS = 32000;
/** 流断了、连接错误、工具输入解析不了，同一轮最多重试几次 */
const MAX_STREAM_RETRIES = 3;

/** 这些错误重发可能就好了：连接中断、超时、限流、服务端 5xx；4xx（参数、鉴权）重发没用 */
function retryable(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError) return true;
  if (err instanceof Anthropic.APIError) {
    const s = err.status;
    return s === undefined || s === 408 || s === 409 || s === 429 || s >= 500;
  }
  // 流解析、工具输入被截断等本地错误也重发这一轮
  return true;
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
  const { llm } = o;
  const log = o.log ?? ((l: string) => console.log(l));
  const anthropic = llm.backend === "anthropic";
  const toolsNow = (): AgentTool[] => (typeof o.tools === "function" ? o.tools() : o.tools);
  const schemaOf = (list: AgentTool[]): BetaTool[] =>
    list.map((t) => {
      const { $schema: _, ...schema } = z.toJSONSchema(t.input) as Record<string, unknown>;
      return {
        name: t.name,
        description: t.description,
        input_schema: schema as BetaTool["input_schema"],
        ...(anthropic ? { eager_input_streaming: true } : {}),
      };
    });
  const messages: BetaMessageParam[] = [{ role: "user", content: o.prompt }];
  const system =
    `${o.system}

## 预算
最多 ${o.maxTurns} 次请求，到了就停、按当时的文件验收。一次请求里可以同时调几个工具：互不依赖的（看几张图、查几个模板）一起调，别一次只调一个。` +
    `先把最有把握的改法做出来、跑检查，再考虑要不要细调。`;
  /** 工具调用（名字 + 参数）→ 上次是第几轮、结果是什么：一模一样的调用、结果也没变就提醒 */
  const seen = new Map<string, { turn: number; out: string }>();
  let slimCutoff = 0;
  const latestOnly = new Set<string>();
  const usage = emptyUsage();
  let turns = 0;
  let checks = 0;
  let lastCheck: CheckResult | null = null;
  let finalText = "";
  if (!llm.price) log(`【模型】不知道 ${llm.model} 的价格，花费按 0 算，花费上限不起作用`);

  const save = async () => {
    await mkdir(dirname(o.transcript), { recursive: true });
    await writeFile(o.transcript, JSON.stringify({ model: llm.model, backend: llm.backend, system, usage, messages: redact(messages) }, null, 1));
  };
  const done = async (ok: boolean, reason: string): Promise<RunResult> => {
    await save();
    log(`【模型】${ok ? "完成" : "停下"}：${reason}（${turns} 轮，$${usage.costUsd.toFixed(2)}）`);
    return { ok, reason, turns, usage, finalText, check: lastCheck };
  };

  for (;;) {
    if (turns >= o.maxTurns) return done(false, `到了轮数上限 ${o.maxTurns}`);
    if (usage.costUsd >= o.maxCostUsd) return done(false, `到了花费上限 $${o.maxCostUsd}`);
    if (o.stopReason) {
      const why = await o.stopReason(turns);
      if (why) return done(false, why);
    }
    const left = o.maxTurns - turns;
    const notes: string[] = [];
    const extra = turns > 0 && o.note ? await o.note(turns) : null;
    if (extra) notes.push(extra);
    // 轮数少的对话（按画面拆开的小对话）只在最后提醒一次
    if (turns > 0 && BUDGET_NOTICES.includes(left) && o.maxTurns >= (left > 3 ? 20 : 8))
      notes.push(
        left > 3
          ? `还剩 ${left} 次请求。别再探索新的方向：把现在最有把握的改法做完、跑检查。`
          : `只剩 ${left} 次请求。现在就把改动收尾（该写的写完、临时的东西清掉），然后用一两句话说明并结束。`,
      );
    if (notes.length) {
      appendNote(messages, notes.join("\n"));
      log(`【程序】${notes.join(" / ")}`);
    }
    turns += 1;
    const current = toolsNow();
    // 瘦身的分界线隔几轮才往后挪一次（见文件头）
    if (!anthropic && turns > SLIM_KEEP && (turns - 1) % SLIM_EVERY === 0) slimCutoff = Math.max(slimCutoff, messages.length - SLIM_KEEP * 2);
    for (const t of current) if (t.latestOnly) latestOnly.add(t.name);
    const sending = anthropic ? messages : slim(messages, slimCutoff, latestOnly);
    const tools = schemaOf(current);
    const byName = new Map(current.map((t) => [t.name, t]));

    let msg: BetaMessage | null = null;
    for (let attempt = 0; !msg; attempt++) {
      const stream = anthropic
        ? llm.client.beta.messages.stream({
            model: llm.model,
            max_tokens: MAX_TOKENS,
            system: [text(system)],
            messages: sending,
            tools,
            cache_control: { type: "ephemeral" },
            output_config: { effort: llm.effort },
            // 安全分类器拒绝时，服务端自动换推荐的模型重做
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          })
        : // DeepSeek：不认识的 beta 参数都不传；它不支持缓存，也不认 effort
          llm.client.beta.messages.stream({ model: llm.model, max_tokens: MAX_TOKENS, system: [text(system)], messages: sending, tools });
      try {
        msg = await stream.finalMessage();
      } catch (err) {
        if (!retryable(err) || attempt >= MAX_STREAM_RETRIES) throw err;
        const waitMs = 1000 * 2 ** attempt;
        log(`【模型】${(err as Error).message || "连接中断"}，${waitMs / 1000} 秒后重发这一轮（第 ${attempt + 1}/${MAX_STREAM_RETRIES} 次）`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    addUsage(usage, llm, msg.usage);
    const said = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
    if (said) {
      finalText = said;
      log(`【模型】${said.length > 400 ? `${said.slice(0, 400)}…` : said}`);
    }

    if (msg.stop_reason === "refusal") return done(false, `模型拒绝了（${msg.stop_details?.category ?? "未说明类别"}）`);
    if (msg.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: msg.content });
      continue;
    }
    const uses = msg.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
    if (msg.stop_reason === "max_tokens") return done(false, `输出到了 ${MAX_TOKENS} token 上限${uses.length ? "，工具输入被截断" : ""}`);
    messages.push({ role: "assistant", content: msg.content });

    if (!uses.length) {
      // 模型说做完了：跑检查
      if (!o.check) return done(true, "模型说做完了");
      lastCheck = await o.check();
      log(`【检查】${lastCheck.ok ? "通过" : "没通过"}\n${indent(lastCheck.report)}`);
      if (lastCheck.ok) return done(true, "检查通过");
      if (++checks > (o.maxChecks ?? 3)) return done(false, `检查 ${checks} 次都没通过`);
      messages.push({ role: "user", content: `程序检查没通过：\n\n${lastCheck.report}\n\n请接着改，改完再结束。` });
      await save();
      continue;
    }

    const results: BetaToolResultBlockParam[] = [];
    for (const u of uses) {
      // 工具会变时，同一轮里前一个调用可能刚换了工具（诊断完马上能用修的工具）：按最新的找
      const r = await runTool((typeof o.tools === "function" ? new Map(toolsNow().map((t) => [t.name, t])) : byName).get(u.name), u, log);
      // 只比文字结果（看图的不比）；中间文件可能改过，所以结果一样才算重复
      if (typeof r.content === "string" && !r.is_error) {
        const key = `${u.name} ${JSON.stringify(u.input)}`;
        const out = r.content;
        const before = seen.get(key);
        if (before && before.out === out) r.content = `${out}\n\n【程序】这次调用和第 ${before.turn} 轮的一模一样，结果也没变。别重复查，换个做法或者直接动手改。`;
        seen.set(key, { turn: turns, out });
      }
      results.push(r);
    }
    messages.push({ role: "user", content: results });
    await save();
  }
}

async function runTool(t: AgentTool | undefined, u: BetaToolUseBlock, log: (l: string) => void): Promise<BetaToolResultBlockParam> {
  const fail = (message: string): BetaToolResultBlockParam => {
    log(`  ✗ ${u.name}：${message.split("\n")[0]}`);
    return { type: "tool_result", tool_use_id: u.id, is_error: true, content: message };
  };
  if (!t) return fail(`没有工具「${u.name}」`);
  const parsed = t.input.safeParse(u.input);
  if (!parsed.success) return fail(`参数不对：${z.prettifyError(parsed.error)}`);
  try {
    const out = await t.run(parsed.data);
    log(`  · ${u.name} ${brief(parsed.data)}`);
    return { type: "tool_result", tool_use_id: u.id, content: out };
  } catch (err) {
    return fail((err as Error).message);
  }
}

/** 上下文瘦身：每隔这么多轮做一次，最近这么多轮的不动 */
const SLIM_EVERY = 4;
const SLIM_KEEP = 3;
const IMAGE_GONE = "（旧图已省略，要看就重新 view）";
const RESULT_GONE = "（过时的结果已省略，以后面那次为准）";

/**
 * messages 的前 cutoff 条瘦身后的副本（第一条是开头的材料，不动）：图片换成一句话，过时的工具结果省掉。
 * 同样的 messages 前缀、同样的 cutoff 结果一样，所以两次瘦身之间发出去的前缀不变。
 */
function slim(messages: BetaMessageParam[], cutoff: number, latestOnly: Set<string>): BetaMessageParam[] {
  if (cutoff <= 1) return messages;
  // 工具调用 id → 工具名；每个 latestOnly 工具最后一次调用的 id
  const nameOf = new Map<string, string>();
  const lastCall = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const b of m.content)
      if (b.type === "tool_use") {
        nameOf.set(b.id, b.name);
        lastCall.set(b.name, b.id);
      }
  }
  return messages.map((m, i) => {
    if (i === 0 || i >= cutoff || m.role !== "user" || typeof m.content === "string") return m;
    const content = m.content.map((b) => {
      if (b.type === "image") return text(IMAGE_GONE);
      if (b.type !== "tool_result") return b;
      const name = nameOf.get(b.tool_use_id) ?? "";
      if (latestOnly.has(name) && lastCall.get(name) !== b.tool_use_id && !b.is_error) return { ...b, content: RESULT_GONE };
      if (typeof b.content === "string" || !b.content) return b;
      return { ...b, content: b.content.map((c) => (c.type === "image" ? text(IMAGE_GONE) : c)) };
    });
    return { ...m, content } as BetaMessageParam;
  });
}

/** 还剩这么多轮时提醒模型收尾 */
const BUDGET_NOTICES = [8, 3];

/** 往最后一条 user 消息后面附一段话（工具结果要排在前面，所以只能加在末尾） */
function appendNote(messages: BetaMessageParam[], note: string): void {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") return;
  const block = text(`【程序】${note}`);
  last.content = typeof last.content === "string" ? [text(last.content), block] : [...last.content, block];
}

const indent = (s: string) =>
  s
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");

/** 日志里的工具参数：长字符串截断 */
function brief(input: unknown): string {
  const s = JSON.stringify(input, (_, v) => (typeof v === "string" && v.length > 60 ? `${v.slice(0, 60)}…（${v.length} 字）` : v));
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

/** 会话记录里的图片换成占位（截图都在录像目录里，不重复存） */
function redact(messages: BetaMessageParam[]): unknown {
  return JSON.parse(
    JSON.stringify(messages, (k, v) =>
      k === "source" && v && typeof v === "object" && v.type === "base64" ? { type: "base64", bytes: Math.round((v.data?.length ?? 0) * 0.75) } : v,
    ),
  );
}
