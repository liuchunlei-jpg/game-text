/**
 * 读游戏脚本 autoscripts/<appId>/<goalId>/script.ts（写法见 game.ts）。
 */
import { access } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ScriptFn } from "./game.js";

export const scriptPath = (goalDir: string) => join(goalDir, "script.ts");

/**
 * 返回每个 step 的脚本函数；没有 script.ts 返回 null。
 * 默认导出的函数用于和目标同名的那一步（没写 steps 的目标只有这一步）。
 * 脚本会被执行：以后做成线上服务时，要放进隔离环境（独立进程或容器）里读。
 */
export async function loadScript(goalDir: string, goalId: string, opts: { fresh?: boolean } = {}): Promise<Map<string, ScriptFn> | null> {
  const file = scriptPath(goalDir);
  try {
    await access(file);
  } catch {
    return null;
  }
  // fresh：脚本刚改过（author 写完马上空跑），绕过模块缓存重新读
  const mod = await import(pathToFileURL(file).href + (opts.fresh ? `?v=${Date.now()}` : ""));
  const out = new Map<string, ScriptFn>();
  if (typeof mod.default === "function") out.set(goalId, mod.default);
  for (const [id, fn] of Object.entries(mod.steps ?? {})) if (typeof fn === "function") out.set(id, fn as ScriptFn);
  if (!out.size) throw new Error(`${file} 没有导出脚本函数（export default 或 export const steps）`);
  return out;
}
