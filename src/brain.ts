import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import type { Action } from "./browser.js";
import type { Config } from "./config.js";
import { StepJsonSchema, StepSchema, type Step } from "./schema.js";

// ───────────────────────────── 提示词 ─────────────────────────────

export function systemPrompt(config: Config): string {
  const { width, height } = config.browser.viewport;
  const s = config.browser.scale;
  const W = width * s;
  const H = height * s;
  return `你在玩一款日文手机网页游戏。你只能通过截图看画面，通过坐标操作。每次你会收到当前这一帧截图和一些文字记忆，需要描述这一帧，并给出下一步的一个动作。

## 坐标
- 截图大小 ${W}×${H} 像素。所有坐标都是**截图上的绝对像素坐标**，原点在左上角。
- 点按钮要点在按钮中心，不要点在边缘。

## 动作
- click：点击 (x, y) 一次。
- repeat：在 (x, y) 连续点击，直到画面大幅变化（对话结束、界面切换）或点满 10 次，期间不会问你。**能用 repeat 的场合尽量用它，省时间**：
  - 连续的剧情对话、开场漫画：repeat 点对话框（或对话框箭头）；
  - 需要反复点同一个地方时（比如要手动点击攻击的战斗）：repeat 点那个位置。
  - **有引导手指、波纹圈、高亮框时不要用 repeat**，用 click 只点一下引导指的位置。
- press：在 (x, y) 长按 ms 毫秒（只在引导明确要求"長押し"时用，1000～1500）。
- drag：从 (x, y) 拖到 (toX, toY)。
- wait：等待 ms 毫秒（只在加载中、播放过场时用，1000～5000）。
- key：按键，如 Escape。
用不到的字段填 null。

## 画面构成
- 游戏是${config.browser.orientation === "landscape" ? "横屏" : "竖屏"}的。
- 截图里叠着平台浮层，**绝对不要点**：右侧边缘的 Q 版小人（平台助手）。
- 平台（G123）的弹窗（条款、通知、注册引导）可以关闭；平台的其他链接不要点。

## 规则（按优先级从高到低）
1. **新手引导优先于一切**：只要画面上有引导的手指图标、波纹圈、高亮框或箭头，就点它指的位置（手指指尖或波纹圈的中心），即使正在战斗也一样，也优先于下面的"补充说明"。
   - 引导手指常常是半透明的，可能在画面边缘或底部导航栏上，要仔细看整个画面，包括四个角。
   - 有引导时，必须把它列进 elements（kind = tutorial_arrow，坐标是它指向的位置）。
   - 同时在 guide 里框出**引导标识本身**（手指图标、波纹圈的外框，不是它指的按钮），框要紧贴标识；程序会用这些框学会自己认引导。没有引导标识时 guide 填 null。
2. 剧情对话：点对话框推进（对话框右下角常有一个箭头）。
3. 有奖励可以领。**不要花费付费货币**，不要点任何购买、充值、课金相关的按钮。
4. 画面像是在加载或播放过场时，可以选择 wait。
5. 看[最近几步]：如果同一个操作已经做了好几次还是没有进展，说明这个操作不对，换一个。
6. [当前界面经验]、[通关路线]、[经验] 是以前几局积累的，可以参考；「有效」比例低的操作（以前做了多半没反应）不要再试。但它们只是参考，**和画面冲突时以画面为准**（尤其是新出现的引导手指）。

## 输出
- 文字说明用中文；界面上的文字尽量保留日文原文，括号里附中文。
- screen.name：如果[当前界面经验]说这一帧像某个已知界面，而你看到的确实是同一个界面，就**沿用那个名字**；是不同的界面（比如多了引导手指、弹窗）才起新名字。
- prevExpectMet：对照[最近几步]最后一条 AI 操作的「预期」，判断这一帧是否达成。
- elements 列出画面上能交互的元素，坐标是元素中心。
- expect 写清楚执行动作后预期看到什么，下一步会用它来判断动作是否生效。
- memoryWrites 只写值得长期记住的新发现，没有就给空数组：
  - fact：跨界面、以后几局也有用的规律（比如底部导航各按钮的位置、某种操作的方法），key 用一个简短的英文主题词，同一主题用同一个 key；
  - screen：只对当前界面有用的经验（key 填 null）；
  - subgoal：本局接下来的小目标（比如"先去强化队伍"），完成后用同一个 key 改写成新的小目标。
${config.hints ? `\n## 补充说明\n${config.hints}` : ""}`;
}

export interface Situation {
  /** 最近几步，每行一条：界面 | 动作 | 结果 */
  recent?: string[];
  /** 截图时画面是否已经稳定；false 表示一直在动（战斗、动画） */
  stable?: boolean;
  /** 其他附加信息，比如"你卡住了" */
  notes?: string[];
  /** 平台上报的当前等级（画面上看不到）；有 state 时不用它 */
  level?: number | null;
  /** [状态]：上报得到的数值、出现过的上报、子目标 */
  state?: string[];
  /** [当前界面经验]：认出的已知界面、以前在这个界面上的操作和结果 */
  screenHint?: string[];
  /** [经验]：以前几局总结的规律 */
  facts?: string[];
  /** [通关路线]：从以前成功的局总结的流程 */
  routes?: string[];
  /** [阶段总结]：每 25 步一段 */
  episodes?: string[];
}

/** 文字记忆的长度上限（字符，约 4k token）；超了按优先级从低到高裁掉 */
const MEMORY_BUDGET_CHARS = 6000;

/**
 * 拼用户消息。优先级：目标 > 状态 > 最近几步 > 当前界面经验 > 通关路线 > 经验 > 阶段总结；
 * 超长时先丢阶段总结，再减经验、路线、界面经验，最后从最早的一步开始删（至少留 3 步）。
 */
export function userPrompt(config: Config, sit: Situation = {}): string {
  const recent = [...(sit.recent ?? [])];
  let episodes = [...(sit.episodes ?? [])];
  let facts = [...(sit.facts ?? [])];
  let screenHint = [...(sit.screenHint ?? [])];
  let routes = [...(sit.routes ?? [])];

  const build = () => {
    const parts = [`[目标]\n${config.goal.trim()}`];
    if (sit.state?.length) parts.push(`[状态]\n${sit.state.join("\n")}`);
    else if (sit.level !== undefined) {
      parts.push(
        `[当前等级]\n${sit.level ?? "未知"}（来自平台上报，画面上看不到等级，不用去找${config.success.levelGte !== undefined ? `；目标是 ${config.success.levelGte} 级` : ""}）`,
      );
    }
    if (episodes.length) parts.push(`[阶段总结]\n${episodes.join("\n")}`);
    parts.push(`[最近几步]\n${recent.length ? recent.join("\n") : "（这是第一步）"}`);
    if (screenHint.length) parts.push(`[当前界面经验]\n${screenHint.join("\n")}`);
    if (routes.length) parts.push(`[通关路线]\n${routes.map((r) => `- ${r}`).join("\n")}`);
    if (facts.length) parts.push(`[经验]\n${facts.map((f) => `- ${f}`).join("\n")}`);
    if (sit.stable === false) {
      parts.push("[画面状态]\n等了几秒画面仍在变化（可能在战斗、播放动画，或者有引导的波纹动画）。");
    }
    if (sit.notes?.length) parts.push(`[提示]\n${sit.notes.join("\n")}`);
    parts.push("描述这一帧，并给出下一步动作。");
    return parts.join("\n\n");
  };

  let text = build();
  while (text.length > MEMORY_BUDGET_CHARS) {
    if (episodes.length) episodes = episodes.slice(1);
    else if (facts.length > 2) facts = facts.slice(0, -1);
    else if (routes.length) routes = routes.slice(0, -1);
    else if (screenHint.length > 1) screenHint = screenHint.slice(0, -1);
    else if (recent.length > 3) recent.shift();
    else break;
    text = build();
  }
  return text;
}

// ───────────────────────────── 后端 ─────────────────────────────

export interface Usage {
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /** 按 API 价格折算的花费（订阅后端不另外收费，只占额度） */
  costUsd: number;
}

export interface BackendResult {
  output: unknown;
  usage: Usage;
  ms: number;
}

export interface Backend {
  name: string;
  /** png 为 null 时只发文字（比如整理知识） */
  call(req: { system: string; text: string; png: Buffer | null; schema: object }): Promise<BackendResult>;
}

/**
 * 用本机 Claude Code 的无头模式（claude -p）调用，走已登录的订阅账号，不需要 API Key。
 * 每次都是独立的一次调用，不累积对话。默认不给任何工具；opts.tools 开放内置工具（比如自动配置时联网查资料用的 WebSearch、WebFetch）。
 */
export function cliBackend(config: Pick<Config, "model">, opts: { tools?: string[] } = {}): Backend {
  const tools = opts.tools ?? [];
  return {
    name: "cli",
    call: ({ system, text, png, schema }) =>
      new Promise((resolve, reject) => {
        const started = Date.now();
        const args = [
          "-p",
          "--input-format", "stream-json",
          "--output-format", "stream-json",
          "--verbose",
          "--model", config.model.name,
          "--effort", config.model.effort,
          "--tools", tools.join(","),
          // -p 模式下需要授权的工具（联网搜索）不预先允许就会被拒
          ...(tools.length ? ["--allowedTools", tools.join(",")] : []),
          "--strict-mcp-config",
          "--no-session-persistence",
          "--system-prompt", system,
          "--json-schema", JSON.stringify(schema),
        ];
        // 有 ANTHROPIC_API_KEY 时 claude 会改用 API 计费，这里去掉，确保走订阅
        const env = { ...process.env };
        delete env.ANTHROPIC_API_KEY;
        const child = spawn("claude", args, { env, stdio: ["pipe", "pipe", "pipe"] });

        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", reject);
        child.stdin.on("error", () => {}); // 子进程提前退出时写 stdin 会 EPIPE，结果以 close 事件为准
        child.on("close", (code) => {
          const result = stdout
            .split("\n")
            .filter((l) => l.startsWith("{"))
            .map((l) => JSON.parse(l))
            .find((m) => m.type === "result");
          if (!result) return reject(new Error(`claude 退出码 ${code}，没有结果：${stderr.slice(-500)}`));
          if (result.is_error) return reject(new Error(`claude 返回错误：${result.subtype} ${String(result.result ?? "").slice(0, 300)}`));
          const u = result.usage ?? {};
          resolve({
            output: result.structured_output,
            usage: {
              inputTokens: u.input_tokens ?? 0,
              cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
              cacheReadTokens: u.cache_read_input_tokens ?? 0,
              outputTokens: u.output_tokens ?? 0,
              costUsd: result.total_cost_usd ?? 0,
            },
            ms: Date.now() - started,
          });
        });

        const message = {
          type: "user",
          message: {
            role: "user",
            content: [
              ...(png ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } }] : []),
              { type: "text", text },
            ],
          },
        };
        child.stdin.end(JSON.stringify(message) + "\n");
      }),
  };
}

/** 通过 DeepSeek Chat Completions API 调用；按峰时价格估算花费，避免低估预算。 */
export function deepseekBackend(config: Config): Backend {
  try {
    process.loadEnvFile(join(resolve(import.meta.dirname, ".."), ".env"));
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("使用 DeepSeek 后端需要在 .env 或环境变量中设置 DEEPSEEK_API_KEY");

  return {
    name: "deepseek",
    call: async ({ system, text, png, schema }) => {
      const started = Date.now();
      const systemWithSchema =
        `${system}\n\n## JSON 输出\n必须只输出符合以下 JSON Schema 的 JSON 对象，不要输出 Markdown 或额外文字：\n${JSON.stringify(schema)}`;
      const content = [
        ...(png
          ? [
              { type: "text", text },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${png.toString("base64")}`, detail: "original" },
              },
            ]
          : [{ type: "text", text }]),
      ];
      const response = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({
          model: config.model.name,
          messages: [
            { role: "system", content: systemWithSchema },
            { role: "user", content },
          ],
          response_format: { type: "json_object" },
          reasoning_effort:
            config.model.effort === "medium" || config.model.effort === "xhigh"
              ? "high"
              : config.model.effort,
          // 推理也算在里面：整理知识（几十个界面、经验）时推理常超过 8192，正文一个字都出不来（finish_reason=length）。
          // 按实际用量计费，上限调大不多花钱
          max_tokens: 32768,
        }),
      });

      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const detail =
          typeof body === "object" && body !== null && "error" in body
            ? JSON.stringify(body.error).slice(0, 500)
            : JSON.stringify(body).slice(0, 500);
        throw new Error(`DeepSeek API HTTP ${response.status}: ${detail}`);
      }
      if (typeof body !== "object" || body === null || !("choices" in body) || !Array.isArray(body.choices)) {
        throw new Error("DeepSeek API 返回格式无效：缺少 choices");
      }
      const choice = body.choices[0];
      const message = typeof choice === "object" && choice !== null && "message" in choice ? choice.message : null;
      const rawOutput = typeof message === "object" && message !== null && "content" in message ? message.content : null;
      if (typeof rawOutput !== "string" || !rawOutput.trim()) {
        const finish = typeof choice === "object" && choice !== null && "finish_reason" in choice ? String(choice.finish_reason) : "?";
        const reasoning =
          typeof message === "object" && message !== null && "reasoning_content" in message && typeof message.reasoning_content === "string"
            ? message.reasoning_content.length
            : 0;
        throw new Error(`DeepSeek API 没有返回 JSON 内容（finish_reason=${finish}，推理 ${reasoning} 字，usage ${JSON.stringify((body as { usage?: unknown }).usage ?? null)}）`);
      }

      let output: unknown;
      try {
        output = JSON.parse(rawOutput);
      } catch {
        throw new Error(`DeepSeek API 返回的内容不是有效 JSON：${rawOutput.slice(0, 300)}`);
      }

      const usage =
        typeof body === "object" && body !== null && "usage" in body && typeof body.usage === "object" && body.usage !== null
          ? body.usage
          : {};
      const numeric = (key: string) => {
        const value = key in usage ? usage[key as keyof typeof usage] : 0;
        return typeof value === "number" && Number.isFinite(value) ? value : 0;
      };
      const promptTokens = numeric("prompt_tokens");
      const completionTokens = numeric("completion_tokens");
      const cachedTokens = Math.min(
        promptTokens,
        numeric("prompt_cache_hit_tokens") ||
          (typeof usage === "object" && "prompt_tokens_details" in usage && usage.prompt_tokens_details
            ? (usage.prompt_tokens_details as { cached_tokens?: number }).cached_tokens ?? 0
            : 0),
      );

      return {
        output,
        usage: {
          inputTokens: promptTokens - cachedTokens,
          cacheWriteTokens: 0,
          cacheReadTokens: cachedTokens,
          outputTokens: completionTokens,
          // 峰时 DeepSeek Flash 单价：输入 $0.30/M、输出 $1.20/M。
          costUsd: (promptTokens * 0.3 + completionTokens * 1.2) / 1_000_000,
        },
        ms: Date.now() - started,
      };
    },
  };
}

export function makeBackend(config: Config): Backend {
  switch (config.model.backend) {
    case "cli":
      return cliBackend(config);
    case "deepseek":
      return deepseekBackend(config);
  }
}

// ───────────────────────────── 决策 ─────────────────────────────

export interface Decision {
  step: Step;
  usage: Usage;
  ms: number;
  attempts: number;
}

/** 一次决策：截图 + 文字记忆 → 结构化的 Step。格式不对就重试一次。 */
export async function decide(backend: Backend, config: Config, png: Buffer, sit: Situation = {}): Promise<Decision> {
  const system = systemPrompt(config);
  const text = userPrompt(config, sit);
  let lastError: unknown;
  const total: Usage = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
  let ms = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await backend.call({ system, text, png, schema: StepJsonSchema });
      for (const k of Object.keys(total) as (keyof Usage)[]) total[k] += r.usage[k];
      ms += r.ms;
      const parsed = StepSchema.safeParse(r.output);
      if (parsed.success) return { step: parsed.data, usage: total, ms, attempts: attempt };
      lastError = new Error(`输出格式不对：${parsed.error.message.slice(0, 300)}`);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** 终端里显示一次决策。 */
export function formatDecision(d: Decision): string {
  const s = d.step;
  const a = s.action;
  const where = a.x !== null ? ` (${a.x}, ${a.y})` : "";
  const extra = a.type === "drag" ? ` → (${a.toX}, ${a.toY})` : a.ms ? ` ${a.ms}ms` : a.key ? ` ${a.key}` : "";
  const other = s.stats.other.map((o) => `${o.name} ${o.value}`).join("，");
  const elements = s.elements
    .map((e, i) => `${i}.${e.label}(${e.x},${e.y})${e.state === "enabled" ? "" : `[${e.state}]`}`)
    .join("  ");
  const u = d.usage;
  const input = u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens;
  const lines = [
    `界面    ${s.screen.name} [${s.screen.type}]`,
    `描述    ${s.summary}`,
    ...(s.dialogText ? [`文字    ${s.dialogText}`] : []),
    `数值    等级 ${s.stats.level ?? "?"}${other ? `，${other}` : ""}`,
    `进展    ${s.progress}`,
    `元素    ${elements}`,
    ...(s.guide ? [`引导    ${s.guide.kind} 框 (${s.guide.x}, ${s.guide.y}) ${s.guide.w}×${s.guide.h}`] : []),
    `动作    ${a.type}${where}${extra} → ${a.target}`,
    `理由    ${a.reason}`,
    `预期    ${a.expect}`,
    ...s.memoryWrites.map((m) => `记忆    [${m.scope}${m.key ? `:${m.key}` : ""}] ${m.text}`),
    `用时    ${(d.ms / 1000).toFixed(1)}s，等价 $${u.costUsd.toFixed(4)}，输入 ${input}（缓存读 ${u.cacheReadTokens}）/ 输出 ${u.outputTokens} tokens${d.attempts > 1 ? `，重试 ${d.attempts - 1} 次` : ""}`,
  ];
  return lines.join("\n");
}

/** 把模型给的动作换成可执行的 Action：坐标从截图像素换算成视口像素，缺字段时返回 null。 */
export function toAction(step: Step, config: Config): Action | null {
  const a = step.action;
  const s = config.browser.scale;
  const px = (v: number | null) => (v === null ? null : Math.round(v / s));
  const x = px(a.x);
  const y = px(a.y);
  switch (a.type) {
    case "click":
      return x !== null && y !== null ? { type: "click", x, y } : null;
    case "repeat":
      return x !== null && y !== null ? { type: "repeat", x, y } : null;
    case "press": // 长按最多 1.5 秒：实测 1.5 秒已能触发攻击，再长只是浪费时间
      return x !== null && y !== null ? { type: "press", x, y, ms: Math.min(Math.max(a.ms ?? 1500, 500), 1500) } : null;
    case "drag": {
      const toX = px(a.toX);
      const toY = px(a.toY);
      return x !== null && y !== null && toX !== null && toY !== null ? { type: "drag", x, y, toX, toY } : null;
    }
    case "wait":
      return { type: "wait", ms: Math.min(Math.max(a.ms ?? 2000, 500), 5_000) };
    case "key":
      return a.key ? { type: "key", key: a.key } : null;
  }
}
