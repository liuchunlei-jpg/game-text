import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";

export const ConfigSchema = z
  .object({
    // G123 的游戏 ID；跨局知识按它分目录（knowledge/<appId>/）。不填就从 url 的 /game/<appId> 取
    appId: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/, "appId 只能包含字母、数字、_ 和 -")
      .optional(),
    url: z.url(),
    goal: z.string(),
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
    hints: z.string().default(""),
  })
  .transform((c, ctx) => {
    const appId = c.appId ?? new URL(c.url).pathname.match(/\/game\/([A-Za-z0-9_-]+)/)?.[1];
    if (!appId) {
      ctx.addIssue({ code: "custom", path: ["appId"], message: "url 里没有 /game/<appId>，请在配置里写 appId" });
      return z.NEVER;
    }
    return { ...c, appId };
  });

export type Config = z.infer<typeof ConfigSchema>;

export async function loadConfig(path: string): Promise<Config> {
  const raw = parse(await readFile(path, "utf8"));
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`配置文件 ${path} 有误：\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
