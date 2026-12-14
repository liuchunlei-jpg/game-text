/**
 * 跑局共用的小工具：main.ts（AI 跑局、训练局）和 runner.ts（只跑脚本的运行器）都用。
 * 这里不能依赖模型相关的代码（brain.ts、llm/），运行器要带着它走。
 */
import type { Action } from "./browser.js";
import type { RepeatResult } from "./macro.js";

/** 动作执行后画面变化低于它，就提示"几乎没变" */
export const NO_CHANGE = 0.03;
/** 变化超过它才算真的切换了画面（战斗动画实测 2%～12%，界面切换 70% 以上） */
export const BIG_CHANGE = 0.3;
/** 不操作的步骤（只等上报）多久看一次 */
export const POLL_MS = 1000;

export function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export const pctText = (d: number) => `${(d * 100).toFixed(1)}%`;

/** 动作执行后的结果描述（给日志和"最近几步"记忆） */
export function resultText(o: { blocked: string | null; macro: RepeatResult | null; action: Action | null; diff: number; animating: boolean }): string {
  const { macro, diff } = o;
  if (o.blocked) return `被拦截：${o.blocked}`;
  if (macro) {
    const p = (macro.diff * 100).toFixed(0);
    return {
      big_change: `连续点了 ${macro.taps} 次后画面大幅变化（${p}%），已停下`,
      max_taps: `连续点满 ${macro.taps} 次，画面没有大变化（${p}%），请看看是不是该换操作`,
      max_time: `连续点了 ${macro.taps} 次到达时间上限，画面没有大变化（${p}%）`,
      external: `连续点了 ${macro.taps} 次，系统停止（已达成目标或被中断）`,
    }[macro.stopReason];
  }
  const pct = pctText(diff);
  if (o.action?.type === "wait") return `等待完成，画面变化 ${pct}`;
  // 前后两帧都没稳定时，小幅变化多半只是动画（战斗、引导波纹），不能说明动作起了作用
  if (o.animating) return `画面一直在动，没法从画面判断这一步有没有效果（变化 ${pct}，多半只是动画）`;
  if (diff < NO_CHANGE) return `画面几乎没变（${pct}），可能没点中或者这里不能点`;
  return `画面有变化（${pct}）`;
}
