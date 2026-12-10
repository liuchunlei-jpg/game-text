/**
 * 配置：每款游戏一份 games/<appId>.yaml，里面是这款游戏的设置、提示词，以及它的各个目标（goals）。
 * 跑局时用 (appId, goalId) 取出一份展开后的 Config：游戏设置 + 这个目标的描述、成功条件、上限。
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isMap, isScalar, LineCounter, parseDocument, type Node } from "yaml";
import { z } from "zod";

export const GAMES_DIR = resolve(import.meta.dirname, "..", "games");

// 校验报错用中文
z.config(z.locales.zhCN());

/** goalId、步骤 id：小写字母、数字，用 - 连接；知识和局都按 goalId 分目录 */
const ID = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "只能用小写字母、数字，用 - 连接，比如 switch-server")
  .describe("小写字母、数字，用 - 连接，比如 switch-server");

const SuccessSchema = z
  .strictObject({
    levelGte: z.number().int().positive().optional().describe("上报里的角色等级（payload.role.level）达到这个数；升级时上报 g_levelup。从当前账号开始算"),
    events: z.array(z.string()).default([]).describe("这些上报类型都出现过，比如 [g_milestone]。从当前账号开始算，和 TestHub checklist 的 exist 一样"),
    stepEvents: z.array(z.string()).default([]).describe("这些上报类型在这一步开始以后都出现过，比如刷新后要等新的 [g_login]"),
    changed: z
      .string()
      .optional()
      .describe("上报里这个字段（从上报 body 算起，比如 payload.game_server_id）出现过至少两个不同的值。从当前账号开始算，和 TestHub checklist 的 changed 一样"),
    forbid: z.array(z.string()).default([]).describe("这一步开始以后出现这些上报类型就判失败并停止，比如异常流程注册时不能创角：[g_createrole]"),
  })
  .refine(
    (s) => s.levelGte !== undefined || s.events.length > 0 || s.stepEvents.length > 0 || s.changed !== undefined,
    "成功条件至少要有一项：levelGte、events、stepEvents 或 changed",
  )
  .describe("成功条件：只看浏览器发出的平台上报（/reports），写了的几项要同时满足（判定见 src/success.ts）");

const LimitsSchema = z.strictObject({
  maxSteps: z.number().int().positive().default(300).describe("最多多少步（AI 步和系统自动步都算）"),
  maxCostUsd: z.number().positive().default(15).describe("AI 花费上限（美元，按 API 价格折算）"),
  maxMinutes: z.number().positive().default(60).describe("时间上限（分钟）"),
});

const StepSchema = z
  .strictObject({
    id: ID.describe("步骤 id，日志、存档里用；小写字母、数字，用 - 连接"),
    name: z.string().describe("给人看的名字，比如「创角」"),
    text: z.string().describe("给 AI 的这一步描述：只写这一步要达成什么（通用规矩已在 system 提示词里）"),
    success: SuccessSchema,
    act: z.boolean().default(true).describe("false：不调用 AI、不操作画面，只等上报（比如刷新后等 g_login）"),
    start: z
      .enum(["none", "reload", "new-account"])
      .default("none")
      .describe("这一步开始前系统先做的事。reload：刷新页面（同一账号再次登录）；new-account：关掉浏览器，用全新的浏览器（新账号）重新打开游戏"),
    limits: LimitsSchema.partial().prefault({}).describe("这一步自己的上限；不写就只受整个目标的上限约束"),
    hints: z.string().default("").describe("只对这一步有用的提示词"),
  })
  .describe("一局里按顺序做的一步：这一步的成功条件满足了就进入下一步");

const GoalSchema = z
  .strictObject({
    name: z.string().describe("给人看的名字，比如「升级」"),
    text: z.string().default("").describe("给 AI 的目标描述：只写要达成什么。有 steps 时是总的说明（可以不写），每步的描述写在步里"),
    success: SuccessSchema.optional().describe("没有 steps 时必填：这个目标的成功条件"),
    act: z.boolean().default(true).describe("没有 steps 时用：false 表示不调用 AI，只打开游戏等上报"),
    steps: z.array(StepSchema).min(1).optional().describe("分步的目标：一局里按顺序做完这些步。写了 steps 就不写 success"),
    limits: LimitsSchema.prefault({}).describe("整个目标（一局）的上限"),
    hints: z.string().default("").describe("只对这个目标有用的提示词，接在游戏的 hints 后面"),
  })
  .refine((g) => (g.steps ? !g.success : !!g.success && !!g.text.trim()), "目标要么写 text + success，要么写 steps（不能同时写 success 和 steps）")
  .refine((g) => !g.steps || new Set(g.steps.map((s) => s.id)).size === g.steps.length, "steps 的 id 不能重复");

const ModelSchema = z.strictObject({
  backend: z.enum(["cli", "deepseek"]).default("cli").describe("cli：本机 claude -p，走订阅账号；deepseek：DeepSeek API（需要 DEEPSEEK_API_KEY）"),
  name: z.string().default("claude-opus-5-5").describe("模型名"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low").describe("推理强度"),
});

/** 不写 viewport 时按屏幕方向取：竖屏和 iPhone 6/7/8 一样 */
const DEFAULT_VIEWPORT = { portrait: { width: 375, height: 667 }, landscape: { width: 667, height: 375 } } as const;

const BrowserSchema = z
  .strictObject({
    orientation: z.enum(["portrait", "landscape"]).default("portrait").describe("屏幕方向：portrait 竖屏，landscape 横屏。会写进给 AI 的提示词；不写 viewport 时决定默认视口"),
    viewport: z
      .strictObject({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .optional()
      .describe("视口（CSS 像素）；不写时竖屏 375×667、横屏 667×375"),
    scale: z.number().positive().default(1).describe("截图分辨率倍数：2 表示截图是视口的 2 倍大，文字更清晰；模型给的坐标要除以它再点击"),
    channel: z.string().default("chrome").describe("chrome：本机安装的 Google Chrome；chromium：Playwright 自带的"),
    headless: z.boolean().default(false).describe("不显示浏览器窗口"),
    locale: z.string().default("ja-JP").describe("浏览器语言"),
  })
  .refine(
    (b) => !b.viewport || b.viewport.width === b.viewport.height || (b.viewport.width > b.viewport.height) === (b.orientation === "landscape"),
    "viewport 的宽高和 orientation 不一致（竖屏要高大于宽，横屏要宽大于高）",
  )
  .transform((b) => ({ ...b, viewport: b.viewport ?? { ...DEFAULT_VIEWPORT[b.orientation] } }));

const SafetySchema = z.strictObject({
  blockKeywords: z.array(z.string()).default([]).describe("动作目标或按钮文字里含这些词就拦截（防止付费）"),
});

export const GameSchema = z
  .strictObject({
    appId: z.string().min(1).describe("G123 的游戏 ID，必须和文件名一致；知识和局都按它分目录"),
    url: z.url().describe("游戏地址"),
    model: ModelSchema.prefault({}).describe("AI 模型；只写和默认值不同的项"),
    browser: BrowserSchema.prefault({}).describe("浏览器；只写和默认值不同的项"),
    safety: SafetySchema.prefault({}).describe("安全守卫"),
    hints: z.string().default("").describe("这款游戏的玩法说明，所有目标共用，放进 system 提示词；只写这款游戏特有的，每条一行「- 」"),
    goals: z
      .record(ID, GoalSchema)
      .refine((g) => Object.keys(g).length > 0, "至少要有一个目标")
      .describe("目标：key 是 goalId（知识、局都按它分目录）"),
  })
  .describe("一款游戏的配置：games/<appId>.yaml");

export type Game = z.infer<typeof GameSchema>;
export type Goal = z.infer<typeof GoalSchema>;

export type Success = z.infer<typeof SuccessSchema>;
export type GoalStep = z.infer<typeof StepSchema>;

/**
 * 一次跑局用的配置：游戏设置 + 选中的目标。
 * goal / success / act / hints 是「当前这一步」的（stepConfig 换步）；steps 是整个目标的所有步。
 */
export type Config = Omit<Game, "goals" | "hints"> & {
  goalId: string;
  goalName: string;
  /** 给 AI 的目标描述（当前这一步） */
  goal: string;
  success: Success;
  act: boolean;
  /** 整个目标（一局）的上限 */
  limits: Goal["limits"];
  /** 游戏 hints + 目标 hints（+ 当前这一步的 hints） */
  hints: string;
  /** 目标的所有步；没写 steps 的目标是一步，id 就是 goalId */
  steps: GoalStep[];
  /** 当前是第几步（从 0 开始） */
  stepIndex: number;
  /** 目标的总说明（有 steps 时） */
  goalText: string;
  /** 游戏 hints + 目标 hints（不含步的 hints） */
  baseHints: string;
};

/** 把一份游戏配置的问题定位到行号：「games/x.yaml:12 goals.levelup.limit：不认识的键」 */
export function parseGame(text: string, file: string): { game: Game | null; errors: string[] } {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const at = (offset: number | undefined) => (offset === undefined ? file : `${file}:${lineCounter.linePos(offset).line}`);
  if (doc.errors.length) return { game: null, errors: doc.errors.map((e) => `${at(e.pos[0])} yaml 语法错误：${e.message.split("\n")[0]}`) };

  /** 沿着路径找最近的节点，返回它的起始位置 */
  const offsetOf = (path: PropertyKey[], key?: string): number | undefined => {
    for (let n = path.length; n >= 0; n--) {
      const node = (n === 0 ? doc.contents : doc.getIn(path.slice(0, n) as (string | number)[], true)) as Node | null;
      if (!node) continue;
      if (key !== undefined && n === path.length && isMap(node)) {
        const pair = node.items.find((p) => isScalar(p.key) && p.key.value === key);
        if (pair && isScalar(pair.key)) return pair.key.range?.[0];
      }
      return node.range?.[0];
    }
    return undefined;
  };
  const result = GameSchema.safeParse(doc.toJS());
  if (result.success) return { game: result.data, errors: [] };
  const errors = result.error.issues.flatMap((issue) => {
    const where = issue.path.join(".") || "（顶层）";
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((k) => `${at(offsetOf(issue.path, k))} ${where === "（顶层）" ? k : `${where}.${k}`}：不认识的键`);
    }
    return [`${at(offsetOf(issue.path))} ${where}：${issue.message}`];
  });
  return { game: null, errors };
}

export async function loadGame(appId: string): Promise<Game> {
  const path = join(GAMES_DIR, `${appId}.yaml`);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`没有游戏配置 ${path}`);
  }
  const { game, errors } = parseGame(text, `games/${appId}.yaml`);
  if (!game) throw new Error(`配置文件有误：\n${errors.join("\n")}`);
  if (game.appId !== appId) throw new Error(`配置文件 ${path} 里的 appId 是 ${game.appId}，和文件名不一致`);
  return game;
}

/** 编辑器用的 JSON Schema（games/schema.json），由 check-games.ts 生成 */
export function gameJsonSchema(): object {
  return z.toJSONSchema(GameSchema, { io: "input", target: "draft-7", unrepresentable: "any" });
}

/** 默认值：check-games.ts 用来提示「和默认值相同，可以不写」 */
export const DEFAULTS = {
  model: ModelSchema.parse({}),
  browser: BrowserSchema.parse({}),
  limits: LimitsSchema.parse({}),
  goal: { act: true },
  step: { act: true, start: "none" },
};

export function goalConfig(game: Game, goalId: string): Config {
  const g = game.goals[goalId];
  if (!g) throw new Error(`${game.appId} 没有目标 ${goalId}，可选：${Object.keys(game.goals).join("、")}`);
  const { goals: _, hints, ...rest } = game;
  const steps: GoalStep[] = g.steps ?? [
    { id: goalId, name: g.name, text: g.text, success: g.success!, act: g.act, start: "none", limits: {}, hints: "" },
  ];
  const baseHints = [hints.trim(), g.hints.trim()].filter(Boolean).join("\n");
  const base: Config = {
    ...rest,
    goalId,
    goalName: g.name,
    goal: "",
    success: steps[0].success,
    act: steps[0].act,
    limits: g.limits,
    hints: baseHints,
    steps,
    stepIndex: 0,
    goalText: g.steps ? g.text.trim() : "",
    baseHints,
  };
  return stepConfig(base, 0);
}

/** 换到第 i 步：goal / success / act / hints 换成这一步的 */
export function stepConfig(config: Config, i: number): Config {
  const st = config.steps[i];
  const multi = config.steps.length > 1;
  const goal = multi
    ? [
        config.goalText,
        `整个流程共 ${config.steps.length} 步：${config.steps.map((s, k) => `${k + 1}.${s.name}`).join(" → ")}。`,
        `现在是第 ${i + 1} 步「${st.name}」，只做这一步：\n${st.text.trim()}`,
      ]
        .filter(Boolean)
        .join("\n")
    : st.text;
  return {
    ...config,
    stepIndex: i,
    goal,
    success: st.success,
    act: st.act,
    hints: [config.baseHints, st.hints.trim()].filter(Boolean).join("\n"),
  };
}

export async function loadConfig(appId: string, goalId: string): Promise<Config> {
  return goalConfig(await loadGame(appId), goalId);
}
