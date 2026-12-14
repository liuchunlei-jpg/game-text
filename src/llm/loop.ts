/**
 * 工具循环：给模型系统提示词、开头的消息和一组工具（我们自己写的函数，没有 shell），模型调工具、我们执行、把结果交回去，
 * 直到模型不再调工具。模型说做完了，再跑程序的检查（check）；不通过就把检查结果追加给模型接着改，最多 maxChecks 次。
 *
 * - 对话只往后追加，不改历史（Claude Opus 5.5 的 thinking 块要原样交回）
 * - 流式请求（输出长、工具输入里有整份脚本）；Anthropic 后端给工具开 eager_input_streaming，所以工具输入自己用 zod 校验
 * - 到轮数、花费上限就停；会话记录（图片换成占位）每轮写到 transcript 文件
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
}

/** 定义工具：input 的类型从 zod schema 推出来 */
export function tool<T extends z.ZodObject>(def: { name: string; description: string; input: T; run: (input: z.infer<T>) => Promise<ToolOutput> }): AgentTool {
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
  tools: AgentTool[];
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
  const tools: BetaTool[] = o.tools.map((t) => {
    const { $schema: _, ...schema } = z.toJSONSchema(t.input) as Record<string, unknown>;
    return {
      name: t.name,
      description: t.description,
      input_schema: schema as BetaTool["input_schema"],
      ...(anthropic ? { eager_input_streaming: true } : {}),
    };
  });
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const messages: BetaMessageParam[] = [{ role: "user", content: o.prompt }];
  const usage = emptyUsage();
  let turns = 0;
  let checks = 0;
  let lastCheck: CheckResult | null = null;
  let finalText = "";
  if (!llm.price) log(`【模型】不知道 ${llm.model} 的价格，花费按 0 算，花费上限不起作用`);

  const save = async () => {
    await mkdir(dirname(o.transcript), { recursive: true });
    await writeFile(o.transcript, JSON.stringify({ model: llm.model, backend: llm.backend, system: o.system, usage, messages: redact(messages) }, null, 1));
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
    turns += 1;

    let msg: BetaMessage | null = null;
    for (let attempt = 0; !msg; attempt++) {
      const stream = anthropic
        ? llm.client.beta.messages.stream({
            model: llm.model,
            max_tokens: MAX_TOKENS,
            system: [text(o.system)],
            messages,
            tools,
            cache_control: { type: "ephemeral" },
            output_config: { effort: llm.effort },
            // 安全分类器拒绝时，服务端自动换推荐的模型重做
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          })
        : // DeepSeek：不认识的 beta 参数都不传；它不支持缓存，也不认 effort
          llm.client.beta.messages.stream({ model: llm.model, max_tokens: MAX_TOKENS, system: [text(o.system)], messages, tools });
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
    for (const u of uses) results.push(await runTool(byName.get(u.name), u, log));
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
