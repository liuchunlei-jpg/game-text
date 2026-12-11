/**
 * 调用模型的客户端：Anthropic Messages API（@anthropic-ai/sdk），或者 DeepSeek 的 Anthropic 兼容接口（同一个 SDK，换 baseURL）。
 * 不用 claude -p、不用 Agent SDK：以后要做成线上服务，不能依赖本机登录的 Claude Code。
 *
 * 环境变量（也可以写在 .env）：
 *   LLM_BACKEND   anthropic（默认）| deepseek
 *   LLM_MODEL     默认 anthropic 用 claude-opus-5-5，deepseek 用 deepseek-flash（DeepSeek 只有 flash 能看图）
 *   LLM_EFFORT    low | medium | high（默认）| xhigh | max，只对 Anthropic 有效
 *   ANTHROPIC_API_KEY / DEEPSEEK_API_KEY
 */
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { ROOT_DIR } from "../paths.js";

export type Backend = "anthropic" | "deepseek";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** 每百万 token 的价格（美元）：输入、输出、缓存读、缓存写 */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  // DeepSeek 按峰时价格估算（和 brain.ts 跑局一样），不支持缓存
  "deepseek-flash": { input: 0.3, output: 1.2, cacheRead: 0.3, cacheWrite: 0.3 },
};

/** 模型的价格（不认识返回 null，按 0 算） */
export const priceOf = (model: string): Price | null => PRICES[model] ?? null;

export interface Llm {
  backend: Backend;
  model: string;
  effort: Effort;
  client: Anthropic;
  /** 不认识的模型按 0 算，打日志提醒 */
  price: Price | null;
}

export function llmFromEnv(): Llm {
  try {
    process.loadEnvFile(join(ROOT_DIR, ".env"));
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const backend = (process.env.LLM_BACKEND ?? "anthropic") as Backend;
  if (backend !== "anthropic" && backend !== "deepseek") throw new Error(`LLM_BACKEND 只能是 anthropic 或 deepseek：${backend}`);
  const effort = (process.env.LLM_EFFORT ?? "high") as Effort;
  if (backend === "deepseek") {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error("LLM_BACKEND=deepseek 需要 DEEPSEEK_API_KEY");
    const model = process.env.LLM_MODEL ?? "deepseek-flash";
    return { backend, model, effort, client: new Anthropic({ apiKey, baseURL: "https://api.deepseek.com/anthropic" }), price: PRICES[model] ?? null };
  }
  const model = process.env.LLM_MODEL ?? "claude-opus-5-5";
  // 不传 apiKey：SDK 自己按 ANTHROPIC_API_KEY、ANTHROPIC_AUTH_TOKEN、ant auth login 的顺序找
  return { backend, model, effort, client: new Anthropic(), price: PRICES[model] ?? null };
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });

export function addUsage(total: Usage, llm: Llm, u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): Usage {
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const p = llm.price;
  const cost = p ? (u.input_tokens * p.input + u.output_tokens * p.output + read * p.cacheRead + write * p.cacheWrite) / 1_000_000 : 0;
  total.inputTokens += u.input_tokens;
  total.outputTokens += u.output_tokens;
  total.cacheReadTokens += read;
  total.cacheWriteTokens += write;
  total.costUsd += cost;
  return total;
}
