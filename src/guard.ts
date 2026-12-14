import type { Action } from "./browser.js";
import type { Config } from "./config.js";
import type { Step } from "./schema.js";

export type Verdict = { ok: true } | { ok: false; reason: string };

/** 点击点周围多少视口像素内的元素文字也要检查 */
const NEAR_PX = 40;

/**
 * 硬规则守卫，不只靠提示词：
 * - 支付拦截：动作目标、以及点击点附近元素的文字里出现付费关键词就拒绝（这一步写了 allowPay 时不拦）
 * - 坐标守卫：超出视口就拒绝
 */
export function checkAction(step: Step, action: Action, config: Config): Verdict {
  if (action.type === "click" || action.type === "repeat" || action.type === "press" || action.type === "drag") {
    const { width, height } = config.browser.viewport;
    const pts = action.type === "drag" ? [[action.x, action.y], [action.toX, action.toY]] : [[action.x, action.y]];
    for (const [x, y] of pts) {
      if (x < 0 || y < 0 || x >= width || y >= height) return { ok: false, reason: `坐标 (${x}, ${y}) 超出视口` };
    }

    const a = step.action;
    const texts = [a.target];
    if (a.x !== null && a.y !== null) {
      for (const e of step.elements) {
        if (Math.hypot(e.x - a.x, e.y - a.y) <= NEAR_PX * config.browser.scale) texts.push(e.label);
      }
    }
    for (const kw of config.allowPay ? [] : config.safety.blockKeywords) {
      const hit = texts.find((t) => t.includes(kw));
      if (hit) return { ok: false, reason: `疑似付费操作：「${hit}」含关键词「${kw}」` };
    }
  }
  return { ok: true };
}
