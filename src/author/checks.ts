/**
 * author 每段的验收（程序做，不调用模型）。模型说做完了就跑；不通过时把 report 交回模型接着改。
 */
import { access } from "node:fs/promises";
import { relative } from "node:path";
import { ROOT_DIR, goalScriptDir } from "../paths.js";
import { dry, formatCoverage, formatDry, formatFrame, formatScanExpect, planCoverage, readPlan, scanExpect } from "../script/check.js";
import { scriptPath } from "../script/load.js";
import { templateProblems } from "../script/edit.js";
import type { CheckResult } from "../llm/loop.js";
import { planMdPath, planPath, typecheckScript, type AuthorCtx } from "./tools.js";

/** 第 1 段：plan.json 格式对、每个有动作的帧都归好了、plan.md 写了 */
export async function checkPlan(c: AuthorCtx): Promise<CheckResult> {
  const problems: string[] = [];
  let plan;
  try {
    plan = await readPlan(planPath(c));
  } catch (err) {
    return { ok: false, report: `还没写 plan，或者格式不对：${(err as Error).message}` };
  }
  try {
    await access(planMdPath(c));
  } catch {
    problems.push("还没写 plan.md");
  }
  const cov = await planCoverage(plan);
  const text = formatCoverage(cov);
  if (text) problems.push(text);
  const names = plan.screens.map((s) => s.name);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  if (dup.length) problems.push(`画面重名：${[...new Set(dup)].join("、")}`);
  const labeled = cov.frames.filter((f) => f.action).length;
  return {
    ok: !problems.length,
    report: problems.length
      ? problems.join("\n")
      : `plan 检查通过：${plan.screens.length} 个画面，${labeled} 个有动作的帧都归好了（人多做的 ${cov.optionalIds.size} 帧）`,
  };
}

/** 模板能用的阈值范围（不该认出的最小差 − 应该认出的最大差）至少这么宽 */
const MIN_RANGE = 3;

/** 应该认出的帧上像素差最多这么大；再大就不是同一个东西了（已有的模板最大的不到 30） */
const MAX_EXPECTED_DIFF = 40;

/** 第 2 段：plan 里每个画面都有模板、用到的模板都截了、没有漏认错认 */
export async function checkTemplates(c: AuthorCtx): Promise<CheckResult> {
  const plan = await readPlan(planPath(c));
  const problems: string[] = [];
  const bare = plan.screens.filter((s) => !s.templates?.length).map((s) => s.name);
  if (bare.length) problems.push(`这些画面还没有模板（set_screen_templates）：${bare.join("、")}`);
  const used = [...new Set(plan.screens.flatMap((s) => s.templates ?? []))];
  const r = await scanExpect(c.app, plan, used);
  const odd = await templateProblems(c.app, (d) => used.includes(d.name));
  if (odd.length) problems.push(`模板参数不合理：\n${odd.join("\n")}`);
  // 能用的阈值范围太窄：演示上刚好分开，真跑时画面稍有不同就漏认或错认，不能算过
  const thin = r.templates.filter((t) => t.maxExpected !== null && t.minOther !== null && t.minOther - t.maxExpected >= 0 && t.minOther - t.maxExpected < MIN_RANGE);
  if (thin.length)
    problems.push(
      `这些模板能用的阈值范围不到 ${MIN_RANGE}，等于分不开，换一块更有区分度的重截（或者那个"不该认出"的画面上其实也有它：写进那个画面的 templates / maybe）：\n` +
        thin.map((t) => `${t.name}：应该认出的最大差 ${t.maxExpected}，不该认出的最小差 ${t.minOther}`).join("\n"),
    );
  // 应该认出的帧上差得很远、靠放宽阈值才"认出"的模板，在哪儿都能对上一块：再把对上的画面都写进 maybe，漏认错认就全过了。
  // 这种模板认不了画面，不能算过
  const loose = r.templates.filter((t) => t.maxExpected !== null && t.maxExpected > MAX_EXPECTED_DIFF);
  if (loose.length)
    problems.push(
      `这些模板在应该认出的帧上像素差超过 ${MAX_EXPECTED_DIFF}，等于没对上（靠放宽阈值认出的，别的画面上随便哪块也能对上）。` +
        `换一块每帧都不变的重截，别拿放宽阈值、写 maybe 凑；实在找不到就在回复里说明是哪个画面、为什么，留给人处理：\n` +
        loose.map((t) => `${t.name}：应该认出的最大差 ${t.maxExpected}（阈值 ${t.threshold}）`).join("\n"),
    );
  const bad = r.templates.filter((t) => t.missed.length || t.wrong.length);
  if (bad.length || r.unknownTemplates.length || r.unlabeled.length || r.duplicated.length || r.missingFrames.length) problems.push(formatScanExpect(r));
  return { ok: !problems.length, report: problems.length ? problems.join("\n\n") : `模板检查通过：${used.length} 个模板，没有漏认、错认\n${formatScanExpect(r)}` };
}

/** 第 3 段：脚本类型检查通过、能加载、空跑不出错、对上率达标 */
export async function checkRules(c: AuthorCtx, pass: number): Promise<CheckResult> {
  const file = scriptPath(goalScriptDir(c.app, c.goal));
  try {
    await access(file);
  } catch {
    return { ok: false, report: `还没写 ${relative(ROOT_DIR, file)}` };
  }
  const errors = await typecheckScript(file);
  if (errors.length) return { ok: false, report: `类型检查有错：\n${errors.join("\n")}` };
  let r;
  try {
    r = await dry(c.app, c.goal, [c.demoDir], { fresh: true });
  } catch (err) {
    return { ok: false, report: `空跑出错：${(err as Error).message}` };
  }
  const crashed = r.steps.filter((s) => s.end.startsWith("出错"));
  const rate = r.total ? r.matched / r.total : 0;
  const ok = !crashed.length && rate >= pass;
  const misses = r.steps
    .flatMap((s) => s.frames)
    .filter((f) => f.verdict !== "对上" && f.verdict !== "可选" && f.verdict !== "没有动作")
    .map(formatFrame);
  return {
    ok,
    report:
      `${formatDry(r)}\n合格线：对上率 ≥ ${Math.round(pass * 100)}%${crashed.length ? "，而且脚本不能出错" : ""}` +
      (misses.length ? `\n对不上的帧：\n${misses.join("\n")}` : ""),
  };
}
