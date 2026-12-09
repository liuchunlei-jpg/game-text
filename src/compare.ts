/**
 * 换模型对比：回放一局的存档，把每一帧（连同当时的"最近几步"上下文）交给别的模型，
 * 和原来的决策逐帧对比动作是否一致、速度和用量。不操作游戏。
 *
 * 用法：
 *   npx tsx src/compare.ts <appId> <goalId> <局的目录> [--models claude-sonnet-5-5,claude-haiku-5-5] [--effort low]
 *
 * 结果在 <run 目录>/compare-<模型>/：NNNN.json、NNNN.mark.png
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { decide, makeBackend, toAction, type Decision, type Situation } from "./brain.js";
import { describeAction, type Action } from "./browser.js";
import { loadConfig, stepConfig, type Config } from "./config.js";
import { drawDecision } from "./frames.js";
import type { Step } from "./schema.js";

interface RunStep {
  step: number;
  /** 分步目标里这一帧属于哪一步（老存档没有） */
  goalStep?: string;
  level: number | null;
  frame: { stable: boolean };
  situation?: Situation;
  decision: Decision | null;
  action: Action | null;
  result: string;
}

/** 老存档没有存 situation，按主循环的格式重建"最近几步"（拦截提示、重复提醒等 notes 无法还原） */
function rebuildSituation(all: RunStep[], i: number): Situation {
  const recent = all
    .slice(Math.max(0, i - 10), i)
    .map((s) => {
      const st = s.decision?.step;
      return st
        ? `#${s.step} ${st.screen.name} | ${describeAction(s.action)} ${st.action.target} | 预期：${st.action.expect} | 结果：${s.result}`
        : `#${s.step} AI 调用失败 | wait 2000ms | 结果：${s.result}`;
    });
  return { recent, stable: all[i].frame.stable, level: all[i].level, notes: [] };
}

type Verdict = "一致" | "相近" | "不同";

/** 动作对比：类型相同且位置在 30 视口像素内算一致；click 和 press 点同一处算相近 */
function judge(a: Action | null, b: Action | null): Verdict {
  if (!a || !b) return a === b ? "一致" : "不同";
  const pointy = (x: Action) => x.type === "click" || x.type === "press" || x.type === "repeat";
  const close = (x: Action, y: Action) =>
    "x" in x && "x" in y && Math.hypot(x.x - y.x, x.y - y.y) <= 30;
  if (a.type === b.type) {
    if (a.type === "wait" || a.type === "key") return "一致";
    return close(a, b) ? "一致" : "不同";
  }
  if (pointy(a) && pointy(b) && close(a, b)) return "相近";
  return "不同";
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function short(step: Step | undefined, a: Action | null): string {
  if (!step) return "（失败）";
  return `${describeAction(a)} ${step.action.target}`.slice(0, 34);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      models: { type: "string", default: "claude-sonnet-5-5,claude-haiku-5-5" },
      effort: { type: "string" },
      concurrency: { type: "string", default: "2" },
    },
  });
  const [appId, goalId, runDir] = positionals;
  if (!appId || !goalId || !runDir) {
    console.error("用法：npx tsx src/compare.ts <appId> <goalId> <run 目录> [--models a,b] [--effort low]");
    process.exit(1);
  }
  const base = await loadConfig(appId, goalId);
  const files = (await readdir(runDir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const steps: RunStep[] = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(runDir, f), "utf8"))));
  const pngs = await Promise.all(files.map((f) => readFile(join(runDir, f.replace(".json", ".png")))));

  const origMs = steps.map((s) => s.decision?.ms ?? 0);
  const origOut = steps.map((s) => s.decision?.usage.outputTokens ?? 0);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const summary: string[] = [
    `基准（原决策）  ${base.model.name}/${base.model.effort}  平均 ${(avg(origMs) / 1000).toFixed(1)}s  输出 ${avg(origOut).toFixed(0)} tok`,
  ];

  for (const model of values.models!.split(",").map((m) => m.trim())) {
    const config: Config = structuredClone(base);
    config.model.name = model;
    if (values.effort) config.model.effort = values.effort as Config["model"]["effort"];
    const backend = makeBackend(config);
    const outDir = join(runDir, `compare-${model}`);
    await mkdir(outDir, { recursive: true });
    console.log(`\n━━ ${model} / effort ${config.model.effort}（${steps.length} 帧）`);

    const rows = await pool(
      steps.map((s, i) => ({ s, i })),
      Number(values.concurrency),
      async ({ s, i }) => {
        const sit = s.situation ?? rebuildSituation(steps, i);
        const name = files[i].slice(0, 4);
        try {
          // 分步目标：用这一帧所在那一步的目标描述
          const k = config.steps.findIndex((x) => x.id === s.goalStep);
          const cfg = k > 0 ? stepConfig(config, k) : config;
          const d = await decide(backend, cfg, pngs[i], sit);
          const a = toAction(d.step, cfg);
          await writeFile(join(outDir, `${name}.json`), JSON.stringify({ situation: sit, ...d, action: a }, null, 2));
          const { width = 0, height = 0 } = await sharp(pngs[i]).metadata();
          await writeFile(join(outDir, `${name}.mark.png`), await drawDecision(pngs[i], width, height, d.step.elements, d.step.action));
          return { name, d, a, verdict: judge(s.action, a) };
        } catch (err) {
          return { name, d: null, a: null, verdict: "不同" as Verdict, error: (err as Error).message };
        }
      },
    );

    for (const [i, r] of rows.entries()) {
      const o = steps[i];
      const mark = r.verdict === "一致" ? "✓" : r.verdict === "相近" ? "≈" : "✗";
      const secs = r.d ? `${(r.d.ms / 1000).toFixed(1)}s` : "-";
      console.log(
        `${r.name} ${mark} ${secs.padStart(5)} | 原：${short(o.decision?.step, o.action).padEnd(34)} | 新：${short(r.d?.step, r.a)}`,
      );
    }
    const ok = rows.filter((r) => r.d);
    const same = rows.filter((r) => r.verdict === "一致").length;
    const near = rows.filter((r) => r.verdict === "相近").length;
    const cost = ok.reduce((a, r) => a + r.d!.usage.costUsd, 0);
    summary.push(
      `${model.padEnd(18)} 平均 ${(avg(ok.map((r) => r.d!.ms)) / 1000).toFixed(1)}s  输出 ${avg(ok.map((r) => r.d!.usage.outputTokens)).toFixed(0)} tok  ` +
        `一致 ${same}、相近 ${near}、不同 ${rows.length - same - near}（共 ${rows.length}）  等价 $${(cost / Math.max(1, ok.length)).toFixed(4)}/步`,
    );
  }
  console.log(`\n${summary.join("\n")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
