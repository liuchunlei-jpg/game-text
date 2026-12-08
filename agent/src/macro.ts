import type { Page } from "playwright";
import { frameDiff, grab } from "./frames.js";

export interface RepeatOptions {
  /** 两次点击的间隔（ms）：给对话的逐字显示、攻击动画留时间 */
  intervalMs?: number;
  /** 最多点几次；到上限就把控制权交还给 AI，防止错过中途出现的引导 */
  maxTaps?: number;
  /** 最长执行多久（ms） */
  maxMs?: number;
  /** 和开始时的画面相比，变化超过它就停（对话结束、界面切换） */
  bigChange?: number;
  /** 外部的停止条件，比如等级已达标、浏览器已关闭 */
  shouldStop?: () => boolean;
}

export interface RepeatResult {
  taps: number;
  /** 停下时和开始时画面的变化占比 */
  diff: number;
  stopReason: "big_change" | "max_taps" | "max_time" | "external";
  ms: number;
}

const DEFAULTS = { intervalMs: 600, maxTaps: 10, maxMs: 10_000, bigChange: 0.25 };

/**
 * 宏动作：连续点击 (x, y)，每点一次截图和开始时比较，画面大幅变化或到上限就停。
 * 适合连续剧情对话、战斗中反复点击攻击。期间不调用 AI。
 * 实测参考：对话翻页 3%～4%，战斗动画 2%～12%，对话结束 / 界面切换 70% 以上。
 */
export async function repeatClick(page: Page, x: number, y: number, opts: RepeatOptions = {}): Promise<RepeatResult> {
  const o = { ...DEFAULTS, ...opts };
  const t0 = Date.now();
  const ref = await grab(page);
  let taps = 0;
  let diff = 0;
  for (;;) {
    await page.mouse.click(x, y);
    taps += 1;
    await page.waitForTimeout(o.intervalMs);
    diff = await frameDiff(ref, await grab(page));
    const ms = Date.now() - t0;
    if (diff >= o.bigChange) return { taps, diff, stopReason: "big_change", ms };
    if (o.shouldStop?.()) return { taps, diff, stopReason: "external", ms };
    if (taps >= o.maxTaps) return { taps, diff, stopReason: "max_taps", ms };
    if (ms >= o.maxMs) return { taps, diff, stopReason: "max_time", ms };
  }
}
