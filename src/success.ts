/**
 * 成功条件的判定：只看浏览器发出的平台上报（signals.ts），不看画面。
 * 写了的几项要同时满足，从当前账号开始算（和 TestHub checklist 的 exist / changed 一样）；
 * forbid 只看这一步开始以后的上报，一出现就判失败。
 */
import type { Success } from "./config.js";
import type { Report } from "./signals.js";

export type { Success };

/** 判定结果：null 表示还没结束 */
export type Outcome = { ok: boolean; reason: string } | null;

/** 要从上报 body 里取出的字段路径（交给 watchSignals），所有步的并集 */
export function capturePaths(all: Success[]): string[] {
  return [...new Set(all.flatMap((s) => (s.changed ? [s.changed] : [])))];
}

/** 上报里某个字段出现过的不同值，按出现顺序 */
function distinctValues(reports: Report[], path: string): string[] {
  const out: string[] = [];
  for (const r of reports) {
    const v = r.values?.[path];
    if (v === undefined || v === null || v === "") continue;
    const text = String(v);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

/** 上报里的最高等级；没有等级时为 null */
export function maxLevel(reports: Report[]): number | null {
  let level: number | null = null;
  for (const r of reports) if (r.level !== null && (level === null || r.level > level)) level = r.level;
  return level;
}

/**
 * account：当前账号开始以后的上报（换新号后从头算）；step：这一步开始以后的上报。
 */
export function judge(s: Success, account: Report[], step: Report[] = account): Outcome {
  const bad = s.forbid.find((t) => step.some((r) => r.type === t));
  if (bad) return { ok: false, reason: `失败：出现了不该出现的上报 ${bad}` };

  const types = new Set(account.map((r) => r.type));
  const met: string[] = [];
  if (s.levelGte !== undefined) {
    const level = maxLevel(account);
    if (level === null || level < s.levelGte) return null;
    met.push(`等级 ${level}`);
  }
  if (s.events.length) {
    if (!s.events.every((t) => types.has(t))) return null;
    met.push(`上报 ${s.events.join("、")}`);
  }
  if (s.stepEvents.length) {
    if (!s.stepEvents.every((t) => step.some((r) => r.type === t))) return null;
    met.push(`这一步出现上报 ${s.stepEvents.join("、")}`);
  }
  if (s.changed) {
    const values = distinctValues(account, s.changed);
    if (values.length < 2) return null;
    met.push(`${s.changed} ${values.join(" → ")}`);
  }
  return { ok: true, reason: `成功：${met.join("，")}` };
}

/** 成功条件拆成一条一条：每条说的是什么、满足了没有（打点校验报告用）。判断和 judge 一致 */
export function explain(s: Success, account: Report[], step: Report[] = account): { text: string; ok: boolean }[] {
  const out: { text: string; ok: boolean }[] = [];
  for (const t of s.forbid) {
    const hit = step.some((r) => r.type === t);
    out.push({ text: hit ? `出现了不该出现的上报 ${t}` : `没有出现上报 ${t}`, ok: !hit });
  }
  if (s.levelGte !== undefined) {
    const level = maxLevel(account);
    out.push({ text: `等级达到 ${s.levelGte} 级（上报的等级：${level ?? "没有"}）`, ok: level !== null && level >= s.levelGte });
  }
  for (const t of s.events) out.push({ text: `出现上报 ${t}`, ok: account.some((r) => r.type === t) });
  for (const t of s.stepEvents) out.push({ text: `这一步出现上报 ${t}`, ok: step.some((r) => r.type === t) });
  if (s.changed) {
    const values = distinctValues(account, s.changed);
    out.push({ text: `${s.changed} 换成另一个值（${values.join(" → ") || "没有值"}）`, ok: values.length >= 2 });
  }
  return out;
}

/** 给人和 AI 看的成功条件，比如「等级达到 2 级」「出现上报 g_milestone」 */
export function describeSuccess(s: Success): string {
  const parts: string[] = [];
  if (s.levelGte !== undefined) parts.push(`等级达到 ${s.levelGte} 级`);
  if (s.events.length) parts.push(`出现上报 ${s.events.join("、")}`);
  if (s.stepEvents.length) parts.push(`这一步出现上报 ${s.stepEvents.join("、")}`);
  if (s.changed) parts.push(`上报的 ${s.changed} 换成另一个值`);
  const text = parts.join("，并且");
  return s.forbid.length ? `${text}（不能出现上报 ${s.forbid.join("、")}）` : text;
}
