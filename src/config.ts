/**
 * 配置：每款游戏一份 games/<appId>.yaml，里面是这款游戏的设置、提示词，以及它的各个目标（goals）。
 * 跑局时用 (appId, goalId) 取出一份展开后的 Config：游戏设置 + 这个目标的描述、成功条件、上限。
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export const GAMES_DIR = resolve(import.meta.dirname, "..", "games");

const ID = z.string().regex(/^[A-Za-z0-9_-]+$/, "只能包含字母、数字、_ 和 -");

const GoalSchema = z.object({
  /** 给人看的名字，比如「升级」 */
  name: z.string(),
  /** 给 AI 的目标描述 */
  text: z.string(),
  // 成功条件：平台上报（/reports）里的角色等级达到 levelGte。
  // 这款游戏画面上看不到等级，升级时平台会上报 g_levelup，payload.role.level 是新等级。
  success: z
    .object({
      levelGte: z.number().int().positive().default(2),
    })
    .prefault({}),
  limits: z
    .object({
      maxSteps: z.number().int().positive().default(300),
      maxCostUsd: z.number().positive().default(15),
      maxMinutes: z.number().positive().default(60),
    })
    .prefault({}),
  /** 只对这个目标有用的提示词，接在游戏的 hints 后面 */
  hints: z.string().default(""),
});

export const GameSchema = z.object({
  /** G123 的游戏 ID，必须和文件名一致；知识和局都按它分目录 */
  appId: ID,
  url: z.url(),
  model: z
    .object({
      // cli：本机 claude -p，走订阅账号；api：ANTHROPIC_API_KEY（未实现）
      backend: z.enum(["cli", "api"]).default("cli"),
      name: z.string().default("claude-opus-5-5"),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
    })
    .prefault({}),
  browser: z
    .object({
      viewport: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        })
        .default({ width: 375, height: 667 }),
      // 截图分辨率倍数：2 表示截图是视口的 2 倍大，文字更清晰；模型给的坐标要除以它再点击
      scale: z.number().positive().default(1),
      // "chrome" 用本机安装的 Google Chrome；"chromium" 用 Playwright 自带的
      channel: z.string().default("chrome"),
      headless: z.boolean().default(false),
      locale: z.string().default("ja-JP"),
    })
    .prefault({}),
  safety: z
    .object({
      blockKeywords: z.array(z.string()).default([]),
    })
    .prefault({}),
  /** 这款游戏特有的提示词，放进 system 提示词 */
  hints: z.string().default(""),
  goals: z.record(ID, GoalSchema).refine((g) => Object.keys(g).length > 0, "至少要有一个目标"),
});

export type Game = z.infer<typeof GameSchema>;
export type Goal = z.infer<typeof GoalSchema>;

/** 一次跑局用的配置：游戏设置 + 选中的目标 */
export type Config = Omit<Game, "goals" | "hints"> & {
  goalId: string;
  goalName: string;
  /** 目标描述 */
  goal: string;
  success: Goal["success"];
  limits: Goal["limits"];
  /** 游戏 hints + 目标 hints */
  hints: string;
};

export async function loadGame(appId: string): Promise<Game> {
  const path = join(GAMES_DIR, `${appId}.yaml`);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`没有游戏配置 ${path}`);
  }
  const result = GameSchema.safeParse(parse(text));
  if (!result.success) throw new Error(`配置文件 ${path} 有误：\n${z.prettifyError(result.error)}`);
  if (result.data.appId !== appId) throw new Error(`配置文件 ${path} 里的 appId 是 ${result.data.appId}，和文件名不一致`);
  return result.data;
}

export function goalConfig(game: Game, goalId: string): Config {
  const g = game.goals[goalId];
  if (!g) throw new Error(`${game.appId} 没有目标 ${goalId}，可选：${Object.keys(game.goals).join("、")}`);
  const { goals: _, hints, ...rest } = game;
  return {
    ...rest,
    goalId,
    goalName: g.name,
    goal: g.text,
    success: g.success,
    limits: g.limits,
    hints: [hints.trim(), g.hints.trim()].filter(Boolean).join("\n"),
  };
}

export async function loadConfig(appId: string, goalId: string): Promise<Config> {
  return goalConfig(await loadGame(appId), goalId);
}
