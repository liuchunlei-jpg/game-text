/**
 * 训练的一轮：① 练习 → ② 提炼（见 docs/pretrain-verify.md §3）。由 control.ts 调用，不单独运行。
 *
 * 训练的目标是把调用 AI 的帧学成不调用 AI（回放脚本、画面规则、引导标识），所以每一轮都开着回放跑，只在回放接不住的地方问 AI：
 *
 *   （探索：--explore N 才有。不回放，每步都问 AI，攒全新的样本 → round-<n>/explore/）
 *   ① 练习：和正式运行一样开着回放、引导标识跑几局，对不上才问 AI → round-<n>/practice/
 *      · 衡量：每一步每局调用几次 AI、在哪些界面、回放为什么没接住（这一轮开始时的知识有多好）
 *      · 判定：每一局都成功、都没调用 AI 的步骤算掌握（verify.ts 的 judgeSteps）
 *   ② 提炼：用人类演示 + 训练的局重新生成知识（build-knowledge.ts 的 distill）→ knowledge/<appId>/
 *      练习局里回放做的步和 AI 补的步合起来是完整的动作序列，一起对齐：AI 补的步过半数局都有就插进回放脚本，
 *      位置、次数随机的学成画面规则。下一轮练习就能少问几次 AI。
 *
 * 没有回放脚本的步骤（刚开始训练、演示没走到），练习局里这一步每帧都问 AI，就是以前的"探索"。
 * 每跑完一局就把花费记到 control.json，超预算、收到停止就不再跑下一局。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { distill } from "../build-knowledge.js";
import { roundDir } from "../paths.js";
import { judgeSteps, playBatch, playOne, runDirsIn, type StepJudgement, type StepState, type VerifySummary } from "./verify.js";

/** 一轮的记录（control.json 的 rounds[]） */
export interface RoundRecord {
  n: number;
  startedAt: string;
  endedAt?: string;
  /** 这一轮开始时已掌握的步骤 */
  replayed: string[];
  /** 探索局（--explore N 才有）：runs 跑出了几局，dirs 是局的目录名（在 round-<n>/explore/ 下） */
  explore?: { runs: number; ok: number; costUsd: number; dirs: string[] };
  /** 练习局：passed / total 几局完成（在 round-<n>/practice/ 下，有 summary.json、report.html） */
  practice?: { passed: number; total: number; costUsd: number };
  distill?: { ok: boolean; version: string | null; costUsd: number };
  /** 以前的训练：提炼之后的自测局（在 round-<n>/selftest/ 下） */
  selftest?: { passed: number; total: number; costUsd: number };
  /** 练习（以前是自测）里每一步调用 AI 的情况（训练要把它降到 0） */
  ai?: Record<string, AiStat>;
  /** 这一轮之后每一步的状态 */
  steps?: StepJudgement[];
}

/** 一步在练习局里调用 AI 的情况 */
export interface AiStat {
  /** 走到这一步的局数 */
  runs: number;
  /** 这些局一共调用了几次 AI */
  calls: number;
  /** 每局平均调用几次（runs 为 0 时为 null） */
  perRun: number | null;
  /** 调用 AI 最多的界面（回放接不住的地方），按次数从多到少 */
  screens: { screen: string; count: number }[];
  /** 回放为什么没接住，按次数从多到少（早期的局没有） */
  whys?: { why: string; count: number }[];
}

const countBy = <T>(xs: T[]): [T, number][] => {
  const m = new Map<T, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
};

/** 从练习（自测）汇总算每一步调用 AI 的情况 */
export function aiStats(v: VerifySummary): Record<string, AiStat> {
  return Object.fromEntries(
    v.steps.map((d, i) => {
      const ss = v.runs.map((r) => r.goalSteps[i]).filter((s) => s?.reached);
      const calls = ss.reduce((a, s) => a + s.llmCalls, 0);
      const frames = ss.flatMap((s) => s.aiFrames);
      const screens = countBy(frames.map((f) => f.screen)).map(([screen, count]) => ({ screen, count }));
      const whys = countBy(frames.map((f) => f.why).filter((x): x is string => !!x)).map(([why, count]) => ({ why, count }));
      return [d.id, { runs: ss.length, calls, perRun: ss.length ? Math.round((calls / ss.length) * 10) / 10 : null, screens, whys }];
    }),
  );
}

/** 一轮需要的上下文（control.ts 提供） */
export interface RoundCtx {
  appId: string;
  goalId: string;
  /** 训练目录 runs/<appId>/<goalId>/train/<时间>/ */
  dir: string;
  params: { explore: number; practice: number };
  /** 不该再跑局了（收到停止，或超预算）；为真时说明原因 */
  halt: () => string | null;
  /** 记一笔花费（等价美元），并保存 control.json */
  spend: (usd: number) => Promise<void>;
  /** 保存 control.json */
  save: () => Promise<void>;
}

async function runCost(runDir: string): Promise<number> {
  try {
    return Number(JSON.parse(await readFile(join(runDir, "run.json"), "utf8")).costUsd) || 0;
  } catch {
    return 0;
  }
}

async function runOk(runDir: string): Promise<boolean> {
  try {
    return String(JSON.parse(await readFile(join(runDir, "run.json"), "utf8")).stopReason ?? "").startsWith("成功");
  } catch {
    return false;
  }
}

/**
 * 跑一轮。prev 是上一轮之后每一步的状态，last 表示这一轮是不是某一步的最后一轮（学满了，没掌握的要定下最终状态），可以按步骤给。
 * 返回练习汇总（一局都没跑出来时为 null）；中途停下时 rec 只填到停下的地方。
 */
export async function runRound(
  ctx: RoundCtx,
  rec: RoundRecord,
  prev: Record<string, StepState>,
  last: boolean | ((id: string) => boolean),
): Promise<VerifySummary | null> {
  // （探索）不回放、每步都问 AI
  if (ctx.params.explore > 0) {
    const exploreDir = roundDir(ctx.dir, rec.n, "explore");
    rec.explore = { runs: 0, ok: 0, costUsd: 0, dirs: [] };
    for (let i = 1; i <= ctx.params.explore && !ctx.halt(); i++) {
      console.log(`\n━━ 第 ${rec.n} 轮 · 探索第 ${i}/${ctx.params.explore} 局（不回放，每步都问 AI）━━`);
      const before = new Set(await runDirsIn(exploreDir));
      const code = await playOne(ctx.appId, ctx.goalId, exploreDir, "explore");
      if (code !== 0) console.log(`这一局异常退出（退出码 ${code}）`);
      const made = (await runDirsIn(exploreDir)).find((d) => !before.has(d));
      if (!made) continue;
      const cost = await runCost(join(exploreDir, made));
      rec.explore.runs++;
      rec.explore.dirs.push(made);
      if (await runOk(join(exploreDir, made))) rec.explore.ok++;
      rec.explore.costUsd += cost;
      await ctx.spend(cost);
    }
    if (ctx.halt()) return null;
  }

  // ① 练习：开着回放跑，对不上才问 AI；衡量调用 AI 的情况、判定每一步
  rec.practice = { passed: 0, total: 0, costUsd: 0 };
  const practice = rec.practice;
  console.log(`\n━━ 第 ${rec.n} 轮 · 练习（开着回放，对不上才问 AI）━━`);
  const v = await playBatch(ctx.appId, ctx.goalId, roundDir(ctx.dir, rec.n, "practice"), ctx.params.practice, "practice", [], () => !!ctx.halt(), async (runDir) => {
    const cost = await runCost(runDir);
    practice.costUsd += cost;
    await ctx.spend(cost);
  });
  if (!v) return null;
  practice.passed = v.verdict.passed;
  practice.total = v.verdict.total;
  rec.ai = aiStats(v);
  rec.steps = judgeSteps(v, prev, last);
  await ctx.save();
  if (ctx.halt()) return v;

  // ② 提炼：把这几局（回放的步 + AI 补的步）学进回放脚本和知识（配置建议在整个训练结束时生成，见 control.ts）
  console.log(`\n━━ 第 ${rec.n} 轮 · 提炼 ━━`);
  const d = await distill(ctx.appId, { suggest: false });
  rec.distill = { ok: d.ok, version: d.version, costUsd: d.costUsd };
  await ctx.spend(d.costUsd);
  return v;
}
