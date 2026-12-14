import type { Action } from "./browser.js";
import type { Config } from "./config.js";

export type Verdict = { ok: true } | { ok: false; reason: string };

/** 硬规则守卫，不只靠提示词。坐标守卫：超出视口就拒绝 */
export function checkAction(action: Action, config: Config): Verdict {
  if (action.type === "click" || action.type === "repeat" || action.type === "press" || action.type === "drag") {
    const { width, height } = config.browser.viewport;
    const pts = action.type === "drag" ? [[action.x, action.y], [action.toX, action.toY]] : [[action.x, action.y]];
    for (const [x, y] of pts) {
      if (x < 0 || y < 0 || x >= width || y >= height) return { ok: false, reason: `坐标 (${x}, ${y}) 超出视口` };
    }
  }
  return { ok: true };
}
