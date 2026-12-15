/**
 * 配置：每款游戏两个文件，都是人写的：
 * - games/<appId>.yaml      测什么：这款游戏的设置、各个目标（goals）的描述、成功条件、上限
 * - games/<appId>.hints.md  怎么玩：给 AI 的提示（游戏通用的、某个目标的、某一步的），见 parseHints
 * 另有所有游戏共用的 games/_common.hints.md：通用经验（写法同 hints.md，小节按 games/_template.yaml 的目标、步骤校验），见 parseCommonHints
 * 跑局时用 (appId, goalId) 取出一份展开后的 Config：游戏设置 + 这个目标的描述、成功条件、上限、提示。
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isMap, isScalar, LineCounter, parse as parseYaml, parseDocument, type Node } from "yaml";
import { z } from "zod";
import { commonHintsPath, gameHintsPath, gameTemplatePath, gameYamlPath, GAMES_DIR } from "./paths.js";

export { GAMES_DIR };

// 校验报错用中文
z.config(z.locales.zhCN());

/** goalId、步骤 id：小写字母、数字，用 - 连接；自动脚本和局都按 goalId 分目录 */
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
    allowPay: z.boolean().default(false).describe("true：这一步要做测试支付，提示词里允许点购买、支付按钮（平时告诉 AI 不要点）"),
    optional: z
      .boolean()
      .default(false)
      .describe("true：这一步要用的功能这款游戏可能没有（比如切换服）。AI 确认找不到，或这一步到了自己的上限，就记为跳过并写明原因，接着做下一步；不算失败"),
    limits: LimitsSchema.partial().prefault({}).describe("这一步自己的上限；不写就只受整个目标的上限约束"),
  })
  .describe("一局里按顺序做的一步：这一步的成功条件满足了就进入下一步");

const GoalSchema = z
  .strictObject({
    name: z.string().describe("给人看的名字，比如「升级」"),
    text: z.string().default("").describe("给 AI 的目标描述：只写要达成什么。有 steps 时是总的说明（可以不写），每步的描述写在步里"),
    success: SuccessSchema.optional().describe("没有 steps 时必填：这个目标的成功条件"),
    act: z.boolean().default(true).describe("没有 steps 时用：false 表示不调用 AI，只打开游戏等上报"),
    allowPay: z.boolean().default(false).describe("没有 steps 时用：true 表示这个目标要做测试支付，提示词里允许点购买、支付按钮"),
    tracking: z
      .union([z.literal(1), z.literal(2)])
      .optional()
      .describe(
        "这个目标是打点校验的哪个阶段：1 一般校验，2 异常检测校验（新号）。写了才录打点，局结束时按每一步的 success 出打点校验报告；阶段 1 的目标里 start: new-account 那一步起算阶段 2",
      ),
    steps: z.array(StepSchema).min(1).optional().describe("分步的目标：一局里按顺序做完这些步。写了 steps 就不写 success"),
    limits: LimitsSchema.prefault({}).describe("整个目标（一局）的上限"),
  })
  .refine((g) => (g.steps ? !g.success : !!g.success && !!g.text.trim()), "目标要么写 text + success，要么写 steps（不能同时写 success 和 steps）")
  .refine((g) => !g.steps || new Set(g.steps.map((s) => s.id)).size === g.steps.length, "steps 的 id 不能重复");

const ModelSchema = z.strictObject({
  backend: z.enum(["cli", "deepseek"]).default("deepseek").describe("cli：本机 claude -p，走订阅账号；deepseek：DeepSeek API（需要 DEEPSEEK_API_KEY）"),
  name: z.string().default("deepseek-flash").describe("模型名"),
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

export const GameSchema = z
  .strictObject({
    appId: z.string().min(1).describe("G123 的游戏 ID，必须和文件名一致；自动脚本和局都按它分目录"),
    url: z.url().describe("游戏地址"),
    model: ModelSchema.prefault({}).describe("AI 模型；只写和默认值不同的项"),
    browser: BrowserSchema.prefault({}).describe("浏览器；只写和默认值不同的项"),
    goals: z
      .record(ID, GoalSchema)
      .refine((g) => Object.keys(g).length > 0, "至少要有一个目标")
      .describe("目标：key 是 goalId（自动脚本、局都按它分目录）"),
  })
  .describe("一款游戏的配置：games/<appId>.yaml");

export type Success = z.infer<typeof SuccessSchema>;
/** yaml 里的一份配置（不含提示） */
export type GameYaml = z.infer<typeof GameSchema>;
/** 下面三个类型带上了 hints.md 里的提示：每条一行「- 」，没有为空字符串 */
export type GoalStep = z.infer<typeof StepSchema> & { hints: string };
export type Goal = Omit<z.infer<typeof GoalSchema>, "steps"> & { hints: string; steps?: GoalStep[] };
export type Game = Omit<GameYaml, "goals"> & { hints: string; goals: Record<string, Goal> };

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
  /** 当前这一步要做测试支付：提示词里允许点购买、支付按钮 */
  allowPay: boolean;
  /** 当前这一步可以跳过（步骤的 optional） */
  optional: boolean;
  /** 打点校验的阶段（目标的 tracking）；没写就不录打点 */
  tracking?: 1 | 2;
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
  /** 所有游戏共用的提示（games/_common.hints.md），整份；commonHints 从它取 */
  common: Hints;
  /** 共用提示里用于当前这一步的：通用 + 这个目标 + 这一步 */
  commonHints: string;
};

/**
 * 解析一款游戏的配置：yaml 原文 + hints.md 原文（没有这个文件传 null）。
 * 问题定位到行号：「games/x.yaml:12 goals.levelup.limit：不认识的键」「games/x.hints.md:8 没有目标 foo」
 */
export function parseGame(text: string, file: string, hintsText: string | null = null): { game: Game | null; errors: string[] } {
  const { yaml, errors } = parseGameYaml(text, file);
  if (!yaml) return { game: null, errors };
  const hintsFile = file.replace(/\.yaml$/, ".hints.md");
  const h = parseHints(hintsText ?? "", hintsFile, yaml);
  if (h.errors.length) return { game: null, errors: h.errors };
  return { game: withHints(yaml, h.hints), errors: [] };
}

/** 只解析 yaml（不含提示） */
export function parseGameYaml(text: string, file: string): { yaml: GameYaml | null; errors: string[] } {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const at = (offset: number | undefined) => (offset === undefined ? file : `${file}:${lineCounter.linePos(offset).line}`);
  if (doc.errors.length) return { yaml: null, errors: doc.errors.map((e) => `${at(e.pos[0])} yaml 语法错误：${e.message.split("\n")[0]}`) };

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
  if (result.success) return { yaml: result.data, errors: [] };
  const hintsFile = file.replace(/\.yaml$/, ".hints.md").replace(/^.*\//, "");
  const errors = result.error.issues.flatMap((issue) => {
    const where = issue.path.join(".") || "（顶层）";
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map(
        (k) =>
          `${at(offsetOf(issue.path, k))} ${where === "（顶层）" ? k : `${where}.${k}`}：` +
          (k === "hints" ? `提示不写在 yaml 里，写到 games/${hintsFile}` : "不认识的键"),
      );
    }
    return [`${at(offsetOf(issue.path))} ${where}：${issue.message}`];
  });
  return { yaml: null, errors };
}

// ───────────────────────────── 提示 hints.md ─────────────────────────────

/** 提示按位置分：游戏通用、某个目标、某一步（key 是 goalId/stepId）。值是「- 」开头的行 */
export interface Hints {
  game: string;
  goals: Record<string, string>;
  steps: Record<string, string>;
}

/** 游戏通用的小节名 */
export const HINTS_GAME_SECTION = "通用";

/**
 * games/<appId>.hints.md 的写法：
 *
 *   # foo 的提示                 ← 标题，随意
 *   ## 通用                      ← 所有目标都用
 *   - 一条提示                    ← 只有「- 」开头的行（和它下面缩进的续行）交给 AI
 *   来源：人工示范 2026-12-10      ← 其他文字、<!-- 注释 --> 只给人看
 *   ## levelup                   ← 只对这个目标
 *   ## tracking / switch-server  ← 只对这个目标的这一步
 *
 * 小节名不是「通用」、已有的 goalId 或「goalId / stepId」就报错；第一个 ## 之前不能写提示。
 */
/** parseHints 校验小节名只用到目标和步骤的 id */
export interface HintSections {
  goals: Record<string, { steps?: { id: string }[] }>;
}

export function parseHints(text: string, file: string, yaml: HintSections): { hints: Hints; errors: string[] } {
  const hints: Hints = { game: "", goals: {}, steps: {} };
  const errors: string[] = [];
  const items = new Map<string, string[]>();
  /** 小节名写错了：下面的提示不再重复报错 */
  const INVALID = "\0invalid";
  let section: string | null = null;
  let current: string[] | null = null;
  let inComment = false;
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\s+$/, "");
    const at = `${file}:${i + 1}`;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      return;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes("-->")) inComment = true;
      return;
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      current = null;
      const name = h2[1].trim();
      if (name === HINTS_GAME_SECTION) section = "game";
      else {
        const [goal, step, ...rest] = name.split("/").map((x) => x.trim());
        const g = yaml.goals[goal];
        if (!g || rest.length) {
          errors.push(`${at} 小节「${name}」：没有这个目标。小节名只能是「${HINTS_GAME_SECTION}」、goalId（${Object.keys(yaml.goals).join("、")}）或「goalId / stepId」`);
          section = INVALID;
          return;
        }
        if (step !== undefined && !g.steps?.some((s) => s.id === step)) {
          errors.push(`${at} 小节「${name}」：目标 ${goal} 没有步骤 ${step}${g.steps ? `（有：${g.steps.map((s) => s.id).join("、")}）` : "（这个目标没有 steps）"}`);
          section = INVALID;
          return;
        }
        section = step === undefined ? goal : `${goal}/${step}`;
      }
      if (items.has(section)) errors.push(`${at} 小节「${name}」重复了`);
      else items.set(section, []);
      return;
    }
    if (/^#\s/.test(line)) {
      current = null;
      return;
    }
    const item = /^[-*]\s+(.+)$/.exec(line);
    if (item) {
      if (section === INVALID) return; // 小节名已经报过错
      if (section === null) {
        errors.push(`${at} 提示要写在「## ${HINTS_GAME_SECTION}」「## goalId」「## goalId / stepId」小节下`);
        return;
      }
      current = items.get(section)!;
      current.push(item[1].trim());
      return;
    }
    // 缩进的续行接到上一条提示；空行、其他文字结束这一条
    if (current && /^\s{2,}\S/.test(line)) current[current.length - 1] += " " + line.trim();
    else current = null;
  });
  for (const [key, list] of items) {
    if (!list.length) continue;
    const text = list.map((l) => `- ${l}`).join("\n");
    if (key === "game") hints.game = text;
    else if (key.includes("/")) hints.steps[key] = text;
    else hints.goals[key] = text;
  }
  return { hints, errors };
}

/** 把提示放进配置 */
export function withHints(yaml: GameYaml, hints: Hints): Game {
  const goals: Record<string, Goal> = {};
  for (const [goalId, g] of Object.entries(yaml.goals)) {
    goals[goalId] = {
      ...g,
      hints: hints.goals[goalId] ?? "",
      steps: g.steps?.map((s) => ({ ...s, hints: hints.steps[`${goalId}/${s.id}`] ?? "" })),
    };
  }
  return { ...yaml, hints: hints.game, goals };
}

export async function loadGame(appId: string): Promise<Game> {
  const path = gameYamlPath(appId);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`没有游戏配置 ${path}`);
  }
  const hintsPath = gameHintsPath(appId);
  const hints = existsSync(hintsPath) ? await readFile(hintsPath, "utf8") : null;
  const { game, errors } = parseGame(text, `games/${appId}.yaml`, hints);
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
  goal: { act: true, allowPay: false },
  step: { act: true, start: "none", allowPay: false, optional: false },
};

export function goalConfig(game: Game, goalId: string, common: Hints = EMPTY_HINTS): Config {
  const g = game.goals[goalId];
  if (!g) throw new Error(`${game.appId} 没有目标 ${goalId}，可选：${Object.keys(game.goals).join("、")}`);
  const { goals: _, hints, ...rest } = game;
  const steps: GoalStep[] = g.steps ?? [
    { id: goalId, name: g.name, text: g.text, success: g.success!, act: g.act, start: "none", allowPay: g.allowPay, optional: false, limits: {}, hints: "" },
  ];
  const baseHints = [hints.trim(), g.hints.trim()].filter(Boolean).join("\n");
  const base: Config = {
    ...rest,
    goalId,
    goalName: g.name,
    goal: "",
    success: steps[0].success,
    act: steps[0].act,
    allowPay: steps[0].allowPay,
    optional: steps[0].optional,
    tracking: g.tracking,
    limits: g.limits,
    hints: baseHints,
    steps,
    stepIndex: 0,
    goalText: g.steps ? g.text.trim() : "",
    baseHints,
    common,
    commonHints: "",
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
    allowPay: st.allowPay,
    optional: st.optional,
    hints: [config.baseHints, st.hints.trim()].filter(Boolean).join("\n"),
    commonHints: [config.common.game, config.common.goals[config.goalId], config.common.steps[`${config.goalId}/${st.id}`]]
      .map((h) => (h ?? "").trim())
      .filter(Boolean)
      .join("\n"),
  };
}

export async function loadConfig(appId: string, goalId: string): Promise<Config> {
  return goalConfig(await loadGame(appId), goalId, await loadCommonHints());
}

// ───────────────────────────── 共用提示 _common.hints.md ─────────────────────────────

export const EMPTY_HINTS: Hints = { game: "", goals: {}, steps: {} };

/** 模板（games/_template.yaml）里的目标和步骤：共用提示的小节按它校验 */
export function templateSections(templateText: string): HintSections {
  const raw = parseYaml(templateText.split("\n").filter((l) => !l.startsWith("#!")).join("\n")) as {
    goals?: Record<string, { steps?: { id: string }[] }>;
  };
  return { goals: raw?.goals ?? {} };
}

/**
 * 解析所有游戏共用的提示 games/_common.hints.md：写法和 games/<appId>.hints.md 一样，
 * 小节是「通用」、模板里的 goalId 或「goalId / stepId」。一款游戏有同名的目标、步骤时才用到对应小节。
 */
export function parseCommonHints(text: string, templateText: string): { hints: Hints; errors: string[] } {
  return parseHints(text, "games/_common.hints.md", templateSections(templateText));
}

export async function loadCommonHints(): Promise<Hints> {
  if (!existsSync(commonHintsPath)) return EMPTY_HINTS;
  const { hints, errors } = parseCommonHints(await readFile(commonHintsPath, "utf8"), await readFile(gameTemplatePath, "utf8"));
  if (errors.length) throw new Error(`共用提示有误：\n${errors.join("\n")}`);
  return hints;
}
