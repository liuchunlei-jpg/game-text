/**
 * train：在真实跑局里修补自动脚本（docs/auto-onboarding.md「train」）。
 *
 * 一轮（程序控制，模型只负责看那几帧、改那条规则）：
 *   ① 跑局：用当前脚本并行跑几局新号（和 play 一样，脚本认不出就交给 AI 走一步）
 *   ② 找漏洞：从 run.json 和每帧记录里找出交给 AI 的帧、点了没反应的规则、没用上的规则、脚本怎么结束的（src/train/holes.ts）
 *   ③ 修：每个漏洞一次新的对话，只给它相关的脚本、那几帧截图、AI 当时的操作（src/train/fix.ts）
 *   ④ 检查：类型、加载、dry 在演示上不退步、scan --expect 不漏认错认变多；退步就整份还原
 *
 * 默认**手动**：跑完一轮、修完就停，人看过报告再接着练。连续几轮由人决定：
 *   npm run g -- train <app> <goal>                 跑一轮
 *   npm run g -- train <app> <goal> --continue      接着这个目标最近一次训练，再跑一轮
 *   npm run g -- train <app> <goal> --rounds 3      这次连着自动跑三轮（确认脚本稳定时用）
 *   npm run g -- train <app> <goal> --from <局目录> --no-fix   只看已有的局里有哪些漏洞，不跑浏览器、不改文件
 *
 * 修一条漏洞没通过验收时，同时开 --attempts 份（默认 3，1 就是不并行）独立的副本再修，谁先通过用谁的（src/train/attempts.ts）；
 * --race 是一上来就并行，不先单独修一次（快，花费是几倍）。
 *
 * 练好的标准：连续 --ok 局成功、而且有脚本的步骤一次 AI 都没调用。轮数、花费到上限就停下交给人。
 * 产物在 runs/<app>/<goal>/train/<时间>/：round-N/（局和 play 一样的报告）、fixes/（每个漏洞的会话记录）、summary.json、holes.md。
 */
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../config.js";
import { llmFromEnv, type Llm } from "../llm/client.js";
import { goalScriptDir, ROOT_DIR, runsDir } from "../paths.js";
import { scriptPath } from "../script/load.js";
import { fixHole, demosFor, type FixOutcome, type TrainCtx } from "./fix.js";
import { raceFix } from "./attempts.js";
import { collectCases, collectNoChangeCases, collectSlowCases, readCases } from "./cases.js";
import { detectHoles, formatHoles, sameHole, trailingClean, type Hole, type HoleId, type TrainRun } from "./holes.js";
import { checkCase } from "../script/check.js";
import { playRuns, playOne, runDirsIn, writeVerifyReport } from "./verify.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- summary.json 按可选字段读 */
type Json = any;

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** 一次没通过的修复，留给下次看：模型最后说的话 + 验收报告，各截一段 */
function attemptText(finalText: string, report: string): string {
  const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
  return `模型说：${cut(finalText.trim() || "（没说）", 600)}\n验收：${cut(report.trim(), 800)}`;
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

interface FixRecord {
  hole: { kind: string; title: string; count: number };
  /** 洞的 key、规则、首帧指纹：跨轮认同一个洞用（holes.ts 的 sameHole；key 里的画面名每局不一样，光比 key 认不出） */
  key: string;
  rule?: string;
  hash?: string;
  /** 修改留下了（验收通过） */
  ok: boolean;
  restored: boolean;
  /** 修复前用例就已经通过，跳过了 */
  skipped?: boolean;
  reason: string;
  turns: number;
  costUsd: number;
  /** 没通过时：模型说改了什么、验收报告（下次修同一个洞时给模型看） */
  attempt?: string;
  /** 模型标成有争议的用例 id（期望不对，等人确认：autoscripts/<app>/<goal>/cases.json 的 disputed） */
  disputed?: string[];
}

interface RoundRecord {
  n: number;
  dir: string;
  at: string;
  runs: TrainRun[];
  clean: number;
  /** 到这一轮结束连续几局干净（跨轮） */
  streak: number;
  holes: { kind: string; title: string; count: number }[];
  fixes: FixRecord[];
  costUsd: number;
}

interface TrainSummary {
  appId: string;
  goalId: string;
  goalName: string;
  startedAt: string;
  updatedAt: string;
  options: Record<string, unknown>;
  backend: string | null;
  verdict: { done: boolean; reason: string; cleanStreak: number; runs: number; clean: number; rounds: number };
  costUsd: number;
  rounds: RoundRecord[];
}

const roundCost = (runs: TrainRun[]) => runs.reduce((n, r) => n + r.costUsd, 0);

/** 文件名里的漏洞名：只留文字和数字 */
const slug = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 24) || "hole";

async function readJson(path: string): Promise<Json | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** 最近一次有 summary.json 的训练（按目录名，时间在前） */
async function latestSession(app: string, goal: string): Promise<string | null> {
  const root = runsDir(app, goal, "train");
  for (const name of (await readdir(root).catch(() => [] as string[])).sort().reverse()) {
    const dir = join(root, name);
    if (await exists(join(dir, "summary.json"))) return dir;
  }
  return null;
}

/** --from 给的是 play/ 下含局的目录，或者单独一局（<时间>-run） */
async function fromRuns(fromDir: string): Promise<string[]> {
  if (basename(fromDir).endsWith("-run")) return [fromDir];
  return (await runDirsIn(fromDir)).map((d) => join(fromDir, d));
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      runs: { type: "string", default: "3" },
      ok: { type: "string", default: "3" },
      rounds: { type: "string", default: "1" },
      parallel: { type: "string", default: String(availableParallelism()) },
      "max-cost": { type: "string", default: "5" },
      "max-fix-cost": { type: "string", default: "2" },
      "max-fixes": { type: "string", default: "5" },
      "max-turns": { type: "string", default: "30" },
      attempts: { type: "string", default: "3" },
      race: { type: "boolean", default: false },
      "no-guides": { type: "boolean", default: false },
      "no-fix": { type: "boolean", default: false },
      from: { type: "string" },
      continue: { type: "boolean", default: false },
      session: { type: "string" },
    },
  });
  const [app, goal] = positionals;
  const runsPerRound = Number(values.runs);
  const okRuns = Number(values.ok);
  const roundsThisRun = Number(values.rounds);
  const parallel = Number(values.parallel);
  const maxCost = Number(values["max-cost"]);
  const maxFixCost = Number(values["max-fix-cost"]);
  const maxFixes = Number(values["max-fixes"]);
  const maxTurns = Number(values["max-turns"]);
  const attempts = Number(values.attempts);
  const race = values.race && attempts > 1;

  if (
    !app ||
    !goal ||
    ![runsPerRound, okRuns, roundsThisRun, parallel, maxFixes, maxTurns, attempts].every((n) => Number.isInteger(n) && n >= 1) ||
    !(maxCost > 0) ||
    !(maxFixCost > 0)
  ) {
    console.error(
      "用法：npm run g -- train <app> <goal> [--runs 3] [--ok 3] [--rounds 1] [--parallel CPU 核数] [--max-cost 5] [--max-fix-cost 2] [--max-fixes 5] [--max-turns 30] [--attempts 3] [--race] [--no-guides] [--no-fix]\n" +
        "      npm run g -- train <app> <goal> --continue [--session <训练的目录>]\n" +
        "      npm run g -- train <app> <goal> --from <含局的目录> [--no-fix]",
    );
    process.exit(1);
  }
  const config = await loadConfig(app, goal);
  const file = scriptPath(goalScriptDir(app, goal));
  if (!(await exists(file))) throw new Error(`train 需要已有的脚本：${relative(ROOT_DIR, file)} 还没有。先用 author 写，或者手写一份`);

  // 接着上一次训练：读它的 summary，下一轮编号、连续干净局数、花费接着算
  const sessionDir = values.session ? resolve(values.session) : values.continue ? await latestSession(app, goal) : null;
  if ((values.continue || values.session) && !sessionDir) throw new Error(`没有 ${app} ${goal} 的训练记录，直接 npm run g -- train ${app} ${goal} 开一轮`);
  const prev: TrainSummary | null = sessionDir ? await readJson(join(sessionDir, "summary.json")) : null;
  if (sessionDir && !prev) throw new Error(`${sessionDir} 里没有 summary.json，不像是训练目录`);
  if (prev?.verdict?.done) {
    console.log(`这个目标已经练好了（连续 ${prev.verdict.cleanStreak} 局不用 AI）。下一步：npm run g -- play ${app} ${goal} --runs 3 --publish`);
    return;
  }

  const fromDir = values.from ? resolve(values.from) : null;
  if (fromDir && !(await exists(fromDir))) throw new Error(`没有目录 ${fromDir}`);
  const trainRoot = sessionDir ?? join(runsDir(app, goal, "train"), `${timestamp()}${fromDir ? "-from" : ""}`);
  await mkdir(trainRoot, { recursive: true });
  const llm: Llm | null = values["no-fix"] ? null : llmFromEnv();

  const startedAt = prev?.startedAt ?? new Date().toISOString();
  let roundNo = (prev?.rounds?.length ?? 0) + 1;
  let streak = prev?.verdict?.cleanStreak ?? 0;
  let sessionCost = prev?.costUsd ?? 0;
  let invocationCost = 0;
  let totalRuns = prev?.verdict?.runs ?? 0;
  let totalClean = prev?.verdict?.clean ?? 0;
  const rounds: RoundRecord[] = prev?.rounds ? [...prev.rounds] : [];
  let lastHoles: Hole[] = [];
  let done = false;
  let reason = "";

  console.log(
    `train ${app} ${goal}（${config.goalName}）：每轮 ${runsPerRound} 局（并行 ${Math.min(parallel, runsPerRound)}），` +
      `练到连续 ${okRuns} 局成功且 0 次 AI；这次跑 ${roundsThisRun} 轮，花费上限 $${maxCost}${llm ? `，模型 ${llm.backend}/${llm.model}` : "，只分析（--no-fix）"}`,
  );
  console.log(`会话：${relative(ROOT_DIR, trainRoot)}/（${prev ? `接着已有 ${prev.rounds.length} 轮，连续 ${streak} 局干净` : "新开"}）`);

  let stop = false;
  process.on("SIGINT", () => {
    if (stop) process.exit(1);
    stop = true;
    console.log("\n收到 Ctrl+C：这一轮收尾后停下（再按一次立即退出）");
  });

  for (let k = 0; k < roundsThisRun && !done && !stop; k++, roundNo++) {
    // ── ① 跑局 ──
    let dirs: string[];
    let roundDir: string;
    if (fromDir && k === 0) {
      dirs = await fromRuns(fromDir);
      roundDir = basename(fromDir).endsWith("-run") ? dirname(fromDir) : fromDir;
      if (!dirs.length) throw new Error(`${fromDir} 里没有局（*-run）`);
      console.log(`\n━━ 第 ${roundNo} 轮：分析已有的局 ${relative(ROOT_DIR, fromDir)}（${dirs.length} 局）━━`);
    } else {
      roundDir = join(trainRoot, `round-${roundNo}`);
      await mkdir(roundDir, { recursive: true });
      console.log(`\n━━ 第 ${roundNo} 轮：跑 ${runsPerRound} 局 ━━`);
      const extra = values["no-guides"] ? ["--no-guides"] : [];
      await playRuns(app, goal, roundDir, runsPerRound, "practice", extra, parallel, () => stop);
      dirs = (await runDirsIn(roundDir)).map((d) => join(roundDir, d));
      if (!dirs.length) {
        reason = "没跑出任何一局";
        break;
      }
      // 没跑起来（没有 run.json / 0 步）的局重跑一次，不算漏洞
      const valid: string[] = [];
      for (const d of dirs) {
        const r = await readJson(join(d, "run.json"));
        if (r && (r.steps ?? 0) > 0) {
          valid.push(d);
          continue;
        }
        if (stop) {
          valid.push(d);
          continue;
        }
        console.log(`一局没跑起来（${basename(d)}），重跑一局`);
        const retry = await playOne(app, goal, roundDir, "practice", extra);
        const rr = await readJson(join(retry.runDir, "run.json"));
        if (rr && (rr.steps ?? 0) > 0) valid.push(retry.runDir);
        else console.log("重跑还是没起来，这一局忽略");
      }
      dirs = valid;
      if (!dirs.length) {
        reason = "几局都没跑起来（没有 run.json / 0 步）";
        break;
      }
      await writeVerifyReport(roundDir, runsPerRound, "practice");
    }

    // ── ② 找漏洞 ──
    const { runs, holes } = await detectHoles(app, goal, dirs);
    lastHoles = holes;
    if (!values["no-fix"]) {
      const added =
        (await collectCases(app, goal, dirs).catch((err) => {
          console.log(`收集用例失败：${(err as Error).message}`);
          return 0;
        })) +
        (await collectSlowCases(app, goal, holes).catch((err) => {
          console.log(`收集认得慢的用例失败：${(err as Error).message}`);
          return 0;
        })) +
        (await collectNoChangeCases(app, goal, holes).catch((err) => {
          console.log(`收集点了没反应的用例失败：${(err as Error).message}`);
          return 0;
        }));
      if (added) console.log(`用例：新增 ${added} 条（autoscripts/${app}/${goal}/cases.json）`);
    }
    const trailing = trailingClean(runs);
    // 这一轮全干净才接着上一轮累加；中间有不干净的局，连续就从它后面重新数
    streak = trailing === runs.length ? streak + trailing : trailing;
    totalRuns += runs.length;
    totalClean += runs.filter((r) => r.clean).length;
    // --from 分析的是以前跑过的局：花费早就花过了，不算进这次调用（不然接着看几遍就重复算）
    const ran = !(fromDir && k === 0);
    const runCost = ran ? roundCost(runs) : 0;
    sessionCost += runCost;
    invocationCost += runCost;
    const summaryRuns = runs.map((r) => `${r.name}：${r.ok ? "成功" : "没成功"}、${r.llmCalls} 次 AI${r.clean ? "（干净）" : ""}`);
    console.log(`\n本局结果：${summaryRuns.join("；")}`);
    console.log(`连续 ${streak}/${okRuns} 局干净；漏洞 ${holes.length} 个，这一轮花费 $${invocationCost.toFixed(2)}（本会话 $${sessionCost.toFixed(2)}）`);
    if (holes.length) console.log(`\n${formatHoles(holes)}`);

    const record: RoundRecord = {
      n: roundNo,
      dir: relative(ROOT_DIR, roundDir),
      at: new Date().toISOString(),
      runs,
      clean: trailing,
      streak,
      holes: holes.map((h) => ({ kind: h.kind, title: h.title, count: h.count })),
      fixes: [],
      costUsd: runCost,
    };
    rounds.push(record);

    if (streak >= okRuns) {
      done = true;
      reason = `连续 ${streak} 局成功、没有调用 AI`;
      break;
    }
    if (stop) {
      reason = "手动停止";
      break;
    }
    if (!holes.length) {
      reason = `有局没成功，但从记录里没找到可修的漏洞（看 round-${roundNo}/report.html）`;
      break;
    }
    if (values["no-fix"] || !llm) {
      reason = "只分析（--no-fix），没有修";
      break;
    }
    if (invocationCost >= maxCost) {
      reason = `这次调用到了花费上限 $${maxCost}`;
      break;
    }

    // ── ③ 修：每个漏洞一次新对话；④ 验收在 fixHole 里 ──
    const fixable = holes.filter((h) => h.kind !== "unused");
    if (!fixable.length) {
      reason = "只剩没用上的规则（只报告，不修）";
      break;
    }
    const picked = fixable.slice(0, maxFixes);
    console.log(`\n━━ 第 ${roundNo} 轮：修 ${picked.length} 个漏洞（共 ${fixable.length} 个可修）━━`);
    let broke = false;
    let changed = false;
    // 跨轮统计同一个洞没修好几次（包括这一轮前面的），累计 2 次就交给人；"已经交给人工"的跳过记录不算。
    // 以前轮"修好了"（验收通过、或者用例已通过跳过）的，这一轮这个洞又出现了，说明没修好，也算一次——
    // 不然验收测不出的洞会每轮"修好"一遍，永远停不下来
    const idOf = (f: FixRecord): HoleId => ({ kind: f.hole?.kind as Hole["kind"], key: f.key || f.hole?.title || "", rule: f.rule, hash: f.hash });
    const failedBefore = (hole: Hole) =>
      rounds.flatMap((r) =>
        (r.fixes ?? []).filter(
          (f) => sameHole(idOf(f), hole) && ((!f.ok && !f.skipped) || (r !== record && f.ok)),
        ),
      );
    /** 修复记录里认洞用的几样 */
    const ident = (hole: Hole) => ({ key: hole.key, ...(hole.rule ? { rule: hole.rule } : {}), ...(hole.hash ? { hash: hole.hash } : {}) });
    for (const [i, hole] of picked.entries()) {
      if (failedBefore(hole).length >= 2) {
        record.fixes.push({
          hole: { kind: hole.kind, title: hole.title, count: hole.count },
          ...ident(hole),
          ok: false,
          restored: false,
          skipped: true,
          reason: "已经修了 2 次没修好，交给人工",
          turns: 0,
          costUsd: 0,
        });
        console.log(`\n【跳过】${hole.title}：已经修了 2 次没修好（没通过验收，或者通过了下一轮还在），交给人工`);
        continue;
      }

      // 修之前先看用例：脚本已经接得住就不修了。
      // 只在脚本比这些局新的时候才能这么跳（这一轮前面的修复改过脚本，或者 --from 分析的是以前的局）：
      // 局就是现在这份脚本跑的，洞却出现了，说明单帧用例测不出它（时序、点的具体位置、别的规则先动了手），照常修
      const newer = changed || !ran;
      const cases = !newer ? [] : await readCases(app, goal).catch(() => []);
      const req = cases.filter((c) => !c.disputed && (hole.frames.some((f) => f.ref === c.source) || (hole.rule && c.rule === hole.rule)));
      if (req.length) {
        let passed = true;
        for (const c of req) {
          try {
            if (!(await checkCase(app, goal, c, { fresh: true })).ok) {
              passed = false;
              break;
            }
          } catch {
            passed = false;
            break;
          }
        }
        if (passed) {
          record.fixes.push({
            hole: { kind: hole.kind, title: hole.title, count: hole.count },
            ...ident(hole),
            ok: true,
            restored: false,
            skipped: true,
            reason: "用例已通过，脚本已经接得住",
            turns: 0,
            costUsd: 0,
          });
          console.log(`\n【跳过】${hole.title}：用例已通过，脚本已经接得住`);
          continue;
        }
      }

      const budget = Math.min(maxFixCost, maxCost - invocationCost);
      if (budget < 0.05) {
        reason = `这次调用到了花费上限 $${maxCost}`;
        broke = true;
        break;
      }
      const fixDir = join(trainRoot, "fixes");
      await mkdir(fixDir, { recursive: true });
      const transcript = join(fixDir, `${roundNo}-${i + 1}-${slug(hole.title)}.json`);
      console.log(`\n【漏洞 ${i + 1}/${picked.length}】${hole.title}（${hole.count} 次），最多 $${budget.toFixed(2)}`);
      try {
        const previous = failedBefore(hole).flatMap((f) => (f.attempt ? [f.attempt] : []));
        const fixOpts = { ctx: await ctxOf(app, goal, dirs), hole, llm, config, transcript, maxTurns, maxCostUsd: budget };
        // --race：一上来就并行几份；否则先单独修一次，没过再并行几份（都带上之前失败的说明）
        let out: FixOutcome = race ? await raceFix({ ...fixOpts, maxCostUsd: Math.min(maxFixCost, (maxCost - invocationCost) / attempts), previous }, attempts) : await fixHole({ ...fixOpts, previous });
        if (!race && out.restored && attempts > 1) {
          const spent = out.result.usage.costUsd;
          const each = Math.min(maxFixCost, (maxCost - invocationCost - spent) / attempts);
          if (each >= 0.05) {
            console.log(`✗ 第一次没通过（${out.result.reason}，${out.result.turns} 轮，$${spent.toFixed(2)}），并行再试 ${attempts} 份`);
            const again = await raceFix({ ...fixOpts, maxCostUsd: each, previous: [...previous, attemptText(out.result.finalText, out.check.report)] }, attempts);
            again.result.turns += out.result.turns;
            again.result.usage.costUsd += spent;
            out = again;
          }
        }
        sessionCost += out.result.usage.costUsd;
        invocationCost += out.result.usage.costUsd;
        const ok = !out.restored;
        const skipped = ok && !out.changed;
        record.fixes.push({
          hole: { kind: hole.kind, title: hole.title, count: hole.count },
          ...ident(hole),
          ok,
          restored: out.restored,
          skipped,
          reason: skipped ? "没有改动" : out.result.reason,
          turns: out.result.turns,
          costUsd: out.result.usage.costUsd,
          // 没通过的记下来给下次修的模型看；通过了的也记：下一轮这个洞还在，就是"验收过了但没修好"
          ...(out.restored || out.changed ? { attempt: `${out.restored ? "" : "（当时验收通过了，但下一轮跑局这个洞还在）"}${attemptText(out.result.finalText, out.check.report)}` } : {}),
          ...(out.disputed.length ? { disputed: out.disputed } : {}),
        });
        if (out.disputed.length) console.log(`有争议的用例（等人确认，cases.json 里的 disputed）：${out.disputed.join("、")}`);
        console.log(
          out.restored
            ? `✗ 验收没通过，已还原：${out.result.reason}（${out.result.turns} 轮，$${out.result.usage.costUsd.toFixed(2)}）`
            : skipped
              ? `【跳过】模型没有改动（${out.result.turns} 轮，$${out.result.usage.costUsd.toFixed(2)}）`
              : `✓ 修改留下：${out.result.ok ? "" : "模型没说完，但"}验收通过（${out.result.turns} 轮，$${out.result.usage.costUsd.toFixed(2)}）`,
        );
        if (out.restored) continue;
        if (!out.changed) continue;
        changed = true;
      } catch (err) {
        record.fixes.push({
          hole: { kind: hole.kind, title: hole.title, count: hole.count },
          ...ident(hole),
          ok: false,
          restored: true,
          reason: (err as Error).message,
          turns: 0,
          costUsd: 0,
        });
        console.log(`✗ 修这个洞时出错，已还原：${(err as Error).message}`);
        continue;
      }
      if (invocationCost >= maxCost) {
        reason = `这次调用到了花费上限 $${maxCost}`;
        broke = true;
        break;
      }
    }
    if (changed) streak = 0; // 脚本变了，之前的干净局不再算
    if (record.fixes.some((f) => !f.ok && !f.skipped) && !changed) reason = "这轮没有修好任何漏洞";
    if (broke) break;
    if (stop) break;
    if (k + 1 < roundsThisRun) console.log(`\n第 ${roundNo} 轮结束，脚本已更新，接着跑第 ${roundNo + 1} 轮`);
  }

  if (!done && !reason) reason = stop ? "手动停止" : `这次调用的 ${roundsThisRun} 轮跑完了`;
  const totalCost = Math.round(sessionCost * 10000) / 10000;
  const summary: TrainSummary = {
    appId: app,
    goalId: goal,
    goalName: config.goalName,
    startedAt,
    updatedAt: new Date().toISOString(),
    options: { runs: runsPerRound, ok: okRuns, rounds: roundsThisRun, parallel, maxCost, maxFixCost, maxFixes, maxTurns, noGuides: values["no-guides"], from: fromDir ? relative(ROOT_DIR, fromDir) : null },
    backend: llm ? `${llm.backend}/${llm.model}` : null,
    verdict: { done, reason, cleanStreak: streak, runs: totalRuns, clean: totalClean, rounds: rounds.length },
    costUsd: totalCost,
    rounds,
  };
  await writeFile(join(trainRoot, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  await writeFile(join(trainRoot, "holes.md"), holesMarkdown(summary, lastHoles));

  console.log(`\n━━ 训练结果：${done ? "练好了" : "还没练好"} ━━`);
  console.log(`${reason}；连续 ${streak}/${okRuns} 局干净，共 ${rounds.length} 轮，累计 $${totalCost.toFixed(2)}`);
  console.log(`汇总：${relative(ROOT_DIR, join(trainRoot, "summary.json"))}；漏洞：${relative(ROOT_DIR, join(trainRoot, "holes.md"))}`);
  if (done) console.log(`下一步：npm run g -- play ${app} ${goal} --runs 3 --publish`);
  else console.log(`看过报告要接着练：npm run g -- train ${app} ${goal} --continue${sessionDir ? "" : `（会话 ${relative(ROOT_DIR, trainRoot)}）`}`);
  process.exit(done ? 0 : 1);
}

/** 修漏洞用的上下文：这一轮的局、演示、plan */
async function ctxOf(app: string, goal: string, runDirs: string[]): Promise<TrainCtx> {
  const planFile = join(goalScriptDir(app, goal), "plan.json");
  return { app, goal, runDirs, demos: await demosFor(app, goal, (await exists(planFile)) ? planFile : null), planFile: (await exists(planFile)) ? planFile : null };
}

function holesMarkdown(s: TrainSummary, holes: Hole[]): string {
  const lines = [
    `# train ${s.appId} / ${s.goalId}：${s.verdict.done ? "练好了" : "还没练好"}`,
    "",
    `${s.verdict.reason}。连续 ${s.verdict.cleanStreak} 局干净，共 ${s.verdict.rounds} 轮、${s.verdict.runs} 局，累计 $${s.costUsd}。`,
    "",
    `更新于 ${s.updatedAt}。模型：${s.backend ?? "（没有修）"}。`,
    "",
    "## 最近一轮检测到的漏洞",
    "",
    holes.length ? holes.map((h, i) => formatHoleMarkdown(h, i)).join("\n\n") : "没有。",
    "",
    "## 每一轮",
    "",
    "| 轮 | 局 | 干净 | 连续干净 | 修了几条 | 花费 |",
    "|---|---|---|---|---|---|",
    ...s.rounds.map((r) => `| ${r.n} | ${r.runs.length} | ${r.clean} | ${r.streak} | ${r.fixes.filter((f) => !f.restored).length}/${r.fixes.length} | $${r.costUsd} |`),
    "",
  ];
  return lines.join("\n");
}

function formatHoleMarkdown(h: Hole, i: number): string {
  const frames = h.frames.length ? `\n\n帧：${h.frames.map((f) => `\`${f.ref}\``).join("、")}` : "";
  return `### ${i + 1}. ${h.title}（${h.count} 次）\n\n${h.detail}${frames}`;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
