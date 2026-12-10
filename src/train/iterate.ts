/**
 * 训练的一轮：① 探索 → ② 提炼 → ③ 自测（见 docs/pretrain-verify.md §3）。由 control.ts 调用，不单独运行。
 *
 *   ① 探索：跑几局，已掌握（可回放）的步骤按回放脚本走，其余步骤每步都问 AI → round-<n>/explore/
 *   ② 提炼：用人类演示 + 所有训练的局重新生成知识（build-knowledge.ts 的 distill）→ knowledge/<appId>/
 *   ③ 自测：开着回放跑几局，按步骤判定掌握了没有（verify.ts 的 judgeSteps）→ round-<n>/selftest/
 *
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
  /** 已掌握、探索时直接回放的步骤 */
  replayed: string[];
  /** 探索局：runs 跑出了几局，dirs 是局的目录名（在 round-<n>/explore/ 下） */
  explore?: { runs: number; ok: number; costUsd: number; dirs: string[] };
  distill?: { ok: boolean; version: string | null; costUsd: number };
  selftest?: { passed: number; total: number; costUsd: number };
  /** 这一轮之后每一步的状态 */
  steps?: StepJudgement[];
}

/** 一轮需要的上下文（control.ts 提供） */
export interface RoundCtx {
  appId: string;
  goalId: string;
  /** 训练目录 runs/<appId>/<goalId>/train/<时间>/ */
  dir: string;
  params: { explore: number; selftest: number };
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
 * 返回自测汇总（没跑自测时为 null）；中途停下时 rec 只填到停下的地方。
 */
export async function runRound(
  ctx: RoundCtx,
  rec: RoundRecord,
  prev: Record<string, StepState>,
  last: boolean | ((id: string) => boolean),
): Promise<VerifySummary | null> {
  // ① 探索
  const exploreDir = roundDir(ctx.dir, rec.n, "explore");
  const extra = rec.replayed.length ? ["--replay-steps", rec.replayed.join(",")] : [];
  rec.explore = { runs: 0, ok: 0, costUsd: 0, dirs: [] };
  for (let i = 1; i <= ctx.params.explore && !ctx.halt(); i++) {
    console.log(`\n━━ 第 ${rec.n} 轮 · 探索第 ${i}/${ctx.params.explore} 局${rec.replayed.length ? `（回放 ${rec.replayed.join("、")}）` : ""} ━━`);
    const before = new Set(await runDirsIn(exploreDir));
    const code = await playOne(ctx.appId, ctx.goalId, exploreDir, "explore", extra);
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

  // ② 提炼（配置建议在整个训练结束时生成，见 control.ts）
  console.log(`\n━━ 第 ${rec.n} 轮 · 提炼 ━━`);
  const d = await distill(ctx.appId, { suggest: false });
  rec.distill = { ok: d.ok, version: d.version, costUsd: d.costUsd };
  await ctx.spend(d.costUsd);
  if (!d.ok || ctx.halt()) return null;

  // ③ 自测
  rec.selftest = { passed: 0, total: 0, costUsd: 0 };
  const selftest = rec.selftest;
  const v = await playBatch(ctx.appId, ctx.goalId, roundDir(ctx.dir, rec.n, "selftest"), ctx.params.selftest, "selftest", [], () => !!ctx.halt(), async (runDir) => {
    const cost = await runCost(runDir);
    selftest.costUsd += cost;
    await ctx.spend(cost);
  });
  if (!v) return null;
  selftest.passed = v.verdict.passed;
  selftest.total = v.verdict.total;
  rec.steps = judgeSteps(v, prev, last);
  await ctx.save();
  return v;
}
