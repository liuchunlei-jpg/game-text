/**
 * 读游戏脚本 autoscripts/<appId>/<goalId>/script.ts（写法见 rules.ts、game.ts）：读成文本，按白名单检查后执行（source.ts）。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScriptFn } from "./game.js";
import { loadScriptSource } from "./source.js";

export const scriptPath = (goalDir: string) => join(goalDir, "script.ts");

/**
 * 返回每个 step 的脚本函数；没有 script.ts 返回 null。
 * 默认导出的函数用于和目标同名的那一步（没写 steps 的目标只有这一步）。
 * 脚本会被执行（先过 source.ts 的白名单检查，但那不是沙箱）。
 */
export async function loadScript(goalDir: string, goalId: string, _opts: { /** 以前绕过模块缓存用，现在每次都重新读文件 */ fresh?: boolean } = {}): Promise<Map<string, ScriptFn> | null> {
  const file = scriptPath(goalDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return null;
  }
  return loadScriptSource(text, file, goalId);
}
