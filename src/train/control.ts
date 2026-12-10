/**
 * 训练（npm run g -- train）：默认只训练一轮（练习 → 提炼，见 iterate.ts），结束时给出下一步建议，什么时候再练由人决定。设计见 docs/pretrain-verify.md §3。
 *
 * 用法：
 *   npx tsx src/train/control.ts <appId> <goalId> [--rounds 1] [--practice 2] [--explore 0] [--verify 0] [--parallel 1] [--budget 30] [--fresh]
 *   npx tsx src/train/control.ts --report <训练目录>      只重新生成训练报告
 *
 *   --rounds    这次连着训练几轮（每轮：练习 --practice 局 → 提炼）
 *   --practice  每轮练习几局：开着回放跑，对不上才问 AI
 *   --explore   每轮先探索几局（默认 0）：不回放、每步都问 AI。回放脚本走歪了、想要全新的样本时用
 *   --verify    训练结束后验证几局（默认 0：验证用 npm run g -- play --runs 3 --publish）
 *   --parallel  最多几局同时跑（默认 1）：练习、探索、验证都按它并行，每局一个浏览器窗口，从左到右并排摆开。
 *               并行时花费要等局跑完才知道，超预算最多多跑 parallel - 1 局
 *   --budget    这次训练的花费上限（等价美元，含提炼和配置建议），超了就不再跑新的局
 *   --fresh     不沿用上次训练的结果，所有步骤从头学、轮数从头算（默认上次已掌握的步骤直接回放）
 *
 * 训练的目标：把调用 AI 的帧学成不调用 AI（回放脚本、画面规则、引导图标）。每轮看练习局里每局调用几次 AI，
 *   记进 status.json 的 history（跨训练），打印变化（50 → 12 → 3）、还在调用 AI 的界面和回放为什么没接住；连着两轮没降就提示人看一看。
 *   练习衡量的是这一轮开始时的知识；这一轮提炼出的新知识，下一轮练习才看得到效果。
 *
 * 每一步的状态：learning 学习中 → replayable 可回放（练习每一局都成功、都没调用 AI）
 *   每一步学了几轮跨训练累计（status.json 的 rounds）。学满 MAX_STEP_ROUNDS 轮还没掌握的给最终判定：
 *   练习都成功但用了 AI → needs-ai 需要 AI；否则 → unlearned 未掌握。之后再训练，每轮都直接给最终判定（--fresh 从头算）。
 *   不调用 AI 的步骤（act: false）不用学，直接算可回放。
 * 轮数跑完、全部步骤都可回放、超预算、收到停止（Ctrl+C / 管理页面）就结束。
 *
 * 数据都在 runs/<appId>/<goalId>/train/<时间>/（不提交，路径见 paths.ts）：
 *   control.json            参数、进程、每一轮的结果、每一步的状态、花费（管理页面读它）
 *   round-<n>/practice/     练习局 + summary.json、report.html
 *   round-<n>/explore/      探索局（--explore N 才有；以前的训练还有 selftest/ 自测局）
 *   verify/                 最终验证（同 npm run g -- play --publish）
 *   report.html             训练报告
 * 产出写到 knowledge/<appId>/（提交）：知识、回放脚本、配置建议，以及每轮更新的 <goalId>/status.json（步骤标签）、
 * 最终验证的 <goalId>/verify.json。确认无误后提交 knowledge/ 即发布。
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { distill } from "../build-knowledge.js";
import { loadConfig } from "../config.js";
import { goalKnowledgeDir, ROOT_DIR, runsDir, trainDir } from "../paths.js";
import { runRound, type AiStat, type RoundCtx, type RoundRecord } from "./iterate.js";
import { judgeSteps, LABEL_TEXT, playBatch, printResult, type StepJudgement, type StepState, type VerifySummary } from "./verify.js";

export interface TrainParams {
  rounds: number;
  /** 每轮练习几局 */
  practice: number;
  /** 每轮先探索几局（不回放） */
  explore: number;
  /** 以前的训练：每轮自测几局 */
  selftest?: number;
  verify: number;
  /** 最多几局同时跑（以前的训练没有，是 1） */
  parallel?: number;
  budget: number;
  fresh: boolean;
}

/** runs/<appId>/<goalId>/train/<时间>/control.json */
export interface TrainControl {
  appId: string;
  goalId: string;
  goalName: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  /** 训练进程（管理页面看它还在不在，判断是不是异常退出了） */
  pid: number;
  state: "running" | "done" | "stopped" | "failed";
  /** 结束原因 */
  reason?: string;
  params: TrainParams;
  spentUsd: number;
  steps: { id: string; name: string; act: boolean }[];
  /** 开始时沿用的已掌握步骤（来自上次训练的 status.json） */
  inherited: string[];
  rounds: RoundRecord[];
  /** 训练结束时每一步的最终状态 */
  final?: StepJudgement[];
  suggest?: { costUsd: number };
  verify?: { passed: number; total: number; done: boolean; alerts: number; costUsd: number };
  /** 由旧的预训练局迁移来的（没有自测、没有步骤状态） */
  legacy?: string;
}

/** knowledge/<appId>/<goalId>/status.json：每一步的状态（提交；verify.ts 读它当步骤标签） */
export interface StepStatusFile {
  appId: string;
  goalId: string;
  /** 来自哪次训练，相对仓库根目录 */
  train: string;
  round: number;
  /** 训练结束了（否则还有 learning 的步骤） */
  final: boolean;
  builtAt: string;
  knowledge: string | null;
  /** rounds：这一步跨训练累计学了几轮；ai：最近一次练习每局调用几次 AI */
  steps: Record<string, { state: StepState; note: string; rounds?: number; ai?: number | null }>;
  /** 每一轮练习里每一步每局调用几次 AI（跨训练累计，--fresh 从头记），看训练有没有效果 */
  history?: AiHistory[];
}

export interface AiHistory {
  at: string;
  /** 来自哪次训练，相对仓库根目录 */
  train: string;
  round: number;
  /** 步骤 id → 每局调用几次 AI（没走到为 null） */
  ai: Record<string, number | null>;
}

/** 一步最多学几轮（跨训练累计）：学满还没掌握就给最终判定（需要 AI / 未掌握） */
const MAX_STEP_ROUNDS = 3;

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export async function readControl(dir: string): Promise<TrainControl | null> {
  try {
    return JSON.parse(await readFile(join(dir, "control.json"), "utf8"));
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** control.json 说在跑，但进程已经没了（被强制结束、机器重启） */
export const crashed = (c: TrainControl) => c.state === "running" && !pidAlive(c.pid);

const money = (n: number) => `$${n.toFixed(2)}`;

const aiSeries = (history: AiHistory[], id: string) => history.map((h) => h.ai[id]).filter((x): x is number => typeof x === "number");

/** 一步每局调用 AI 次数的变化（最近几轮），比如「50 → 12 → 3」；没有记录为空串 */
function aiTrend(history: AiHistory[], id: string, keep = 5): string {
  const xs = aiSeries(history, id);
  return (xs.length > keep ? "… → " : "") + xs.slice(-keep).join(" → ");
}

/** 连着两轮调用 AI 没有明显下降（还没降到 0） */
function aiStalled(history: AiHistory[], id: string): boolean {
  const xs = aiSeries(history, id);
  return xs.length >= 3 && xs.at(-1)! > 0 && xs.at(-1)! >= xs.at(-3)! * 0.9;
}

/** 这一轮之后打印：每一步调用 AI 的变化和回放接不住的界面 */
function printAi(rec: RoundRecord, steps: { id: string; name: string; act: boolean }[], history: AiHistory[]): void {
  if (!rec.ai) return;
  console.log(`\n━━ 第 ${rec.n} 轮 · 调用 AI（练习每局，这一轮开始时的知识）━━`);
  for (const s of steps.filter((x) => x.act)) {
    const a = rec.ai[s.id];
    if (!a?.runs) {
      console.log(`  ${s.name}：没走到`);
      continue;
    }
    const top = <T>(xs: T[], f: (x: T) => string) => xs.slice(0, 6).map(f).join("、") + (xs.length > 6 ? " …" : "");
    console.log(`  ${s.name}：${aiTrend(history, s.id)} 次` + (a.calls ? `（${a.runs} 局共 ${a.calls} 次）` : "，不用 AI 了"));
    if (!a.calls) continue;
    console.log(`    还在问 AI 的界面：${top(a.screens, (x) => `${x.screen}×${x.count}`)}`);
    if (a.whys?.length) console.log(`    回放为什么没接住：${top(a.whys, (x) => `${x.why}×${x.count}`)}`);
  }
}

/** 训练节奏：根据这次训练的结果，建议下一步做什么（只打印，不自动跑） */
function nextSteps(
  c: TrainControl,
  steps: { id: string; name: string; act: boolean }[],
  states: Record<string, StepState>,
  learned: Record<string, number>,
  history: AiHistory[],
): string[] {
  const { appId, goalId } = c;
  const g = (cmd: string) => `npm run g -- ${cmd} ${appId} ${goalId}`;
  const names = (st: StepState) => steps.filter((s) => s.act && states[s.id] === st).map((s) => s.name);
  if (c.state !== "done") return [`这次训练没有跑完（${c.reason ?? c.state}）：再跑 ${g("train")} 接着学，已经掌握的步骤会沿用`];
  const out: string[] = [];
  const [learning, unlearned, needsAi] = [names("learning"), names("unlearned"), names("needs-ai")];
  const last = c.rounds.at(-1);
  if (learning.length) {
    if (last?.practice && last.practice.total > 0 && last.practice.passed === 0 && !last.steps?.some((j) => j.state === "replayable")) {
      out.push(`练习局一局都没走通（${learning.join("、")}）：先看报告里的练习局，AI 卡住的地方人一眼就懂的，补进 games/${appId}.hints.md，再 ${g("train")}`);
    } else {
      const most = Math.max(...steps.filter((s) => states[s.id] === "learning").map((s) => learned[s.id]));
      out.push(`${learning.join("、")} 还在学（最多已学 ${most}/${MAX_STEP_ROUNDS} 轮）：再训练一轮 ${g("train")}`);
    }
  }
  for (const s of steps.filter((x) => x.act && states[x.id] !== "replayable" && aiStalled(history, x.id))) {
    out.push(
      `${s.name} 调用 AI 连着两轮没降（${aiTrend(history, s.id)}）：看报告里练习局还在问 AI 的界面，回放为什么接不住；人一眼能看懂的补进 games/${appId}.hints.md`,
    );
  }
  if (unlearned.length) {
    out.push(
      `${unlearned.join("、")} 学满 ${MAX_STEP_ROUNDS} 轮仍不稳定：看报告和 knowledge/${appId}/suggestions.md 补提示，再 ${g("train")}（之后每轮都直接判定；想从头算轮数加 --fresh）`,
    );
  }
  if (needsAi.length) out.push(`${needsAi.join("、")} 每局都离不开 AI（位置不固定、要输入等），验证时调用 AI 不算异常`);
  if (!learning.length && !unlearned.length) {
    out.push(`每一步都能完成了：${g("play")} 拿知识跑一局看看；上线前 ${g("play")} --runs 3 --publish，通过后提交 games/ 和 knowledge/`);
  } else if (steps.some((s) => s.act && states[s.id] === "replayable")) {
    out.push(`想看看已经掌握的部分：${g("play")}`);
  }
  out.push(
    `这次花费 ${money(c.spentUsd)}；每轮练习 ${c.params.practice} 局${c.params.explore ? `、探索 ${c.params.explore} 局` : ""}${(c.params.parallel ?? 1) > 1 ? `（最多 ${c.params.parallel} 局并行）` : ""}`,
  );
  return out;
}

// ───────────────────────────── 报告 ─────────────────────────────

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const STATE_CLASS: Record<StepState, string> = { replayable: "ok", "needs-ai": "warn", unlearned: "bad", learning: "dim" };

function stateCell(j: StepJudgement | undefined, ai?: AiStat): string {
  if (!j) return '<td class="dim">—</td>';
  const where = ai?.screens.map((x) => `${x.screen}×${x.count}`).join("、") ?? "";
  const a = ai && ai.perRun !== null ? `<div class="dim" title="${esc(where)}">AI ${ai.perRun} 次/局</div>` : "";
  return `<td class="${STATE_CLASS[j.state]}" title="${esc(j.note)}">${LABEL_TEXT[j.state]}${a}</td>`;
}

export function renderTrainReport(c: TrainControl): string {
  const stateText =
    c.state === "running" ? (crashed(c) ? "异常退出" : "训练中") : c.state === "done" ? "已结束" : c.state === "stopped" ? "已停止" : "出错";
  const hasExplore = c.rounds.some((r) => r.explore);
  const hasSelftest = c.rounds.some((r) => r.selftest);
  const head =
    `<tr><th>轮</th>${hasExplore ? "<th>探索</th>" : ""}<th>练习</th><th>提炼</th>${hasSelftest ? "<th>自测</th>" : ""}<th>花费</th>` +
    c.steps.map((s) => `<th title="${esc(s.id)}">${esc(s.name)}</th>`).join("") +
    `</tr>`;
  const rows = c.rounds
    .map((r) => {
      const ex = r.explore
        ? `${r.explore.ok}/${r.explore.runs} 局成功` +
          (r.explore.dirs.length
            ? `<div class="runs">${r.explore.dirs.map((d, i) => `<a href="round-${r.n}/explore/${esc(d)}/report.html">${i + 1}</a>`).join(" ")}</div>`
            : "")
        : "—";
      const pr = r.practice ? `<a href="round-${r.n}/practice/report.html">${r.practice.passed}/${r.practice.total} 局完成</a>` : "—";
      const di = r.distill ? (r.distill.ok ? `知识 ${esc(r.distill.version)}` : '<span class="bad">没有成功的步骤，没生成</span>') : "—";
      const st = r.selftest ? `<a href="round-${r.n}/selftest/report.html">${r.selftest.passed}/${r.selftest.total} 局完成</a>` : "—";
      const cost = (r.explore?.costUsd ?? 0) + (r.practice?.costUsd ?? 0) + (r.distill?.costUsd ?? 0) + (r.selftest?.costUsd ?? 0);
      const by = new Map((r.steps ?? []).map((j) => [j.id, j]));
      return (
        `<tr><td>${r.n}</td>${hasExplore ? `<td>${ex}</td>` : ""}<td>${pr}</td><td>${di}</td>${hasSelftest ? `<td>${st}</td>` : ""}<td>${money(cost)}</td>` +
        `${c.steps.map((s) => stateCell(by.get(s.id), r.ai?.[s.id])).join("")}</tr>`
      );
    })
    .join("");
  const cols = 4 + (hasExplore ? 1 : 0) + (hasSelftest ? 1 : 0) + c.steps.length;
  const fin = c.final
    ? `<h2>最终状态</h2><table><tr><th>步骤</th><th>状态</th><th>依据</th></tr>` +
      c.final
        .map((j) => {
          const s = c.steps.find((x) => x.id === j.id);
          return `<tr><td>${esc(s?.name ?? j.id)} <span class="dim">${esc(j.id)}</span></td>${stateCell(j)}<td>${esc(j.note)}</td></tr>`;
        })
        .join("") +
      `</table>`
    : "";
  const ver = c.verify
    ? `<h2>最终验证</h2><p><a href="verify/report.html" class="${c.verify.done ? "ok" : "bad"}">${c.verify.done ? "完成" : "未完成"}（${c.verify.passed}/${c.verify.total} 局）</a>` +
      `${c.verify.alerts ? `，<span class="warn">${c.verify.alerts} 条异常</span>` : ""} · ${money(c.verify.costUsd)}</p>`
    : "";
  const p = c.params;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>训练 ${esc(c.appId)} / ${esc(c.goalId)}：${stateText}</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2129;--dim:#86909c;--line:#e5e6eb;--ok:#16a34a;--bad:#dc2626;--warn:#d97706}
@media (prefers-color-scheme:dark){:root{--bg:#17181a;--card:#222326;--fg:#e5e6eb;--dim:#8a8f98;--line:#33353a}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans",sans-serif}
main{max-width:1200px;padding:20px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}
.meta{color:var(--dim);font-size:13px}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.dim{color:var(--dim)}
table{border-collapse:collapse;width:100%;background:var(--card)}
th,td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
th{font-weight:600;background:var(--bg)}
.runs a{margin-right:4px}
a{color:inherit}
</style>
</head>
<body>
<main>
<h1>训练报告：${esc(c.appId)} / ${esc(c.goalId)}（${esc(c.goalName)}）</h1>
<div class="meta">${esc(localTime(c.startedAt))} 开始${c.endedAt ? ` · ${esc(localTime(c.endedAt))} 结束` : ""} · ${stateText}${c.reason ? `：${esc(c.reason)}` : ""} · 花费 ${money(c.spentUsd)}${c.legacy ? "" : ` / 预算 ${money(p.budget)}`}</div>
<div class="meta" ${c.legacy ? "hidden" : ""}>参数：最多 ${p.rounds} 轮 · 每轮${p.practice ? `练习 ${p.practice} 局` : ""}${p.explore ? ` 探索 ${p.explore} 局` : ""}${p.selftest ? ` 自测 ${p.selftest} 局` : ""} · 验证 ${p.verify} 局${p.fresh ? " · 从头学" : ""}${c.inherited.length ? ` · 沿用已掌握：${esc(c.inherited.join("、"))}` : ""}</div>
${c.legacy ? `<p class="warn">${esc(c.legacy)}</p>` : ""}
<h2>每一轮</h2>
<table>${head}${rows || `<tr><td colspan="${cols}" class="dim">还没有</td></tr>`}</table>
${fin}
${ver}
</main>
</body>
</html>
`;
}

// ───────────────────────────── 主流程 ─────────────────────────────

const int = (v: string | undefined, name: string, min: number): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} 要是不小于 ${min} 的整数：${v}`);
  return n;
};

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      rounds: { type: "string", default: "1" },
      practice: { type: "string", default: "2" },
      explore: { type: "string", default: "0" },
      verify: { type: "string", default: "0" },
      parallel: { type: "string", default: "1" },
      budget: { type: "string", default: "30" },
      fresh: { type: "boolean", default: false },
      report: { type: "string" },
    },
  });
  if (values.report) {
    const dir = resolve(values.report);
    const c = await readControl(dir);
    if (!c) throw new Error(`${dir} 下没有 control.json`);
    await writeFile(join(dir, "report.html"), renderTrainReport(c));
    console.log(`报告：${join(dir, "report.html")}`);
    return;
  }
  const [appId, goalId] = positionals;
  if (!appId || !goalId) {
    console.error(
      "用法：npx tsx src/train/control.ts <appId> <goalId> [--rounds 1] [--practice 2] [--explore 0] [--verify 0] [--parallel 1] [--budget 30] [--fresh]\n" +
        "      npx tsx src/train/control.ts --report <训练目录>",
    );
    process.exit(1);
  }
  const params: TrainParams = {
    rounds: int(values.rounds, "rounds", 1),
    practice: int(values.practice, "practice", 1),
    explore: int(values.explore, "explore", 0),
    verify: int(values.verify, "verify", 0),
    parallel: int(values.parallel, "parallel", 1),
    budget: Number(values.budget),
    fresh: values.fresh,
  };
  if (!(params.budget > 0)) throw new Error(`--budget 要大于 0：${values.budget}`);
  const config = await loadConfig(appId, goalId); // 先校验配置和 goalId

  // 同一个目标同时只能有一个训练
  const trainRoot = runsDir(appId, goalId, "train");
  for (const name of existsSync(trainRoot) ? await readdir(trainRoot) : []) {
    const c = await readControl(join(trainRoot, name));
    if (c?.state === "running" && pidAlive(c.pid)) throw new Error(`这个目标正在训练（进程 ${c.pid}，${join(trainRoot, name)}）`);
  }

  const statusPath = join(goalKnowledgeDir(appId, goalId), "status.json");
  const prevStatus = params.fresh ? null : await readJson<StepStatusFile>(statusPath);
  let states: Record<string, StepState> = {};
  for (const s of config.steps) {
    states[s.id] = !s.act || prevStatus?.steps?.[s.id]?.state === "replayable" ? "replayable" : "learning";
  }
  /** 每一步跨训练累计学了几轮 */
  const learned: Record<string, number> = Object.fromEntries(config.steps.map((s) => [s.id, prevStatus?.steps?.[s.id]?.rounds ?? 0]));
  const isLast = (id: string) => learned[id] >= MAX_STEP_ROUNDS;
  /** 调用 AI 的变化（跨训练） */
  const history: AiHistory[] = [...(prevStatus?.history ?? [])];
  /** 每一步最近一次练习每局调用几次 AI */
  const lastAi: Record<string, number | null> = Object.fromEntries(config.steps.map((s) => [s.id, prevStatus?.steps?.[s.id]?.ai ?? null]));
  const dir = trainDir(appId, goalId, timestamp());
  await mkdir(dir, { recursive: true });
  const now = () => new Date().toISOString();
  const c: TrainControl = {
    appId,
    goalId,
    goalName: config.goalName,
    startedAt: now(),
    updatedAt: now(),
    pid: process.pid,
    state: "running",
    params,
    spentUsd: 0,
    steps: config.steps.map((s) => ({ id: s.id, name: s.name, act: s.act })),
    inherited: config.steps.filter((s) => s.act && states[s.id] === "replayable").map((s) => s.id),
    rounds: [],
  };
  const save = async () => {
    c.updatedAt = now();
    await writeFile(join(dir, "control.json"), JSON.stringify(c, null, 2) + "\n");
    await writeFile(join(dir, "report.html"), renderTrainReport(c));
  };
  const writeStatus = async (round: number, final: boolean, notes: Map<string, string>, version: string | null) => {
    const out: StepStatusFile = {
      appId,
      goalId,
      train: relative(ROOT_DIR, dir),
      round,
      final,
      builtAt: now(),
      knowledge: version,
      steps: Object.fromEntries(
        config.steps.map((s) => [s.id, { state: states[s.id], note: notes.get(s.id) ?? "", rounds: learned[s.id], ai: lastAi[s.id] }]),
      ),
      history,
    };
    await mkdir(dirname(statusPath), { recursive: true });
    await writeFile(statusPath, JSON.stringify(out, null, 2) + "\n");
  };

  let stopRequested = false;
  process.on("SIGINT", () => {
    if (stopRequested) process.exit(1);
    stopRequested = true;
    console.log("\n收到停止：当前这一局收尾后结束训练（再按一次立即退出）");
  });
  const halt = () => (stopRequested ? "收到停止" : c.spentUsd >= params.budget ? `花费 ${money(c.spentUsd)} 达到预算 ${money(params.budget)}` : null);
  console.log(`训练 ${appId}/${goalId}：${dir}`);
  if (c.inherited.length) console.log(`沿用上次训练已掌握的步骤：${c.inherited.join("、")}（--fresh 从头学）`);
  await save();

  const notes = new Map<string, string>();
  try {
    let lastPractice: VerifySummary | null = null;
    let version: string | null = prevStatus?.knowledge ?? null;
    const learning = () => config.steps.filter((s) => states[s.id] === "learning");
    for (let n = 1; n <= params.rounds && learning().length && !halt(); n++) {
      const rec: RoundRecord = { n, startedAt: now(), replayed: config.steps.filter((s) => s.act && states[s.id] === "replayable").map((s) => s.id) };
      c.rounds.push(rec);
      await save();
      const ctx: RoundCtx = {
        appId,
        goalId,
        dir,
        params: { ...params, parallel: params.parallel ?? 1 },
        halt,
        save,
        spend: async (usd) => {
          c.spentUsd += usd;
          await save();
        },
      };
      for (const s of learning()) learned[s.id] += 1;
      const v = await runRound(ctx, rec, states, isLast);
      rec.endedAt = now();
      if (rec.distill?.version) version = rec.distill.version;
      if (v && rec.steps) {
        lastPractice = v;
        states = Object.fromEntries(rec.steps.map((j) => [j.id, j.state]));
        for (const j of rec.steps) notes.set(j.id, j.note);
        if (rec.ai) {
          const ai = Object.fromEntries(config.steps.map((s) => [s.id, rec.ai?.[s.id]?.perRun ?? null]));
          Object.assign(lastAi, ai);
          history.push({ at: now(), train: relative(ROOT_DIR, dir), round: n, ai });
          printAi(rec, config.steps, history);
        }
        await writeStatus(n, !learning().length, notes, version);
      }
      await save();
    }

    if (stopRequested) {
      c.state = "stopped";
      c.reason = "收到停止";
      return;
    }
    // 结束：学满轮数、还没有练习结果的步骤（一局都没跑出来）记为未掌握；没学满的继续是"学习中"，下次训练接着学
    const budgetHit = halt();
    for (const s of learning().filter((x) => isLast(x.id))) {
      const j = lastPractice ? judgeSteps(lastPractice, states, true).find((x) => x.id === s.id) : undefined;
      states[s.id] = j?.state ?? "unlearned";
      notes.set(s.id, j?.note ?? "没有练习结果（一局都没跑出来，或中途停下）");
    }
    const left = learning();
    c.final = config.steps.map((s) => ({ id: s.id, state: states[s.id], note: notes.get(s.id) ?? (s.act ? "" : "只等上报，不用学") }));
    await writeStatus(c.rounds.length, !left.length, notes, version);
    c.reason = budgetHit ?? (left.length ? `训练了 ${c.rounds.length} 轮，${left.length} 步还在学` : "每一步都有了结果");
    await save();

    // 配置建议：还有没掌握的步骤才需要（一次 AI 调用）
    if (c.final.some((j) => j.state !== "replayable") && !halt()) {
      console.log("\n━━ 配置建议 ━━");
      const d = await distill(appId, { suggest: true, only: "suggest" });
      c.suggest = { costUsd: d.costUsd };
      c.spentUsd += d.costUsd;
      await save();
    }

    // 最终验证
    if (params.verify > 0 && !halt()) {
      let cost = 0;
      const vdir = join(dir, "verify");
      const v = await playBatch(appId, goalId, vdir, params.verify, "verify", [], () => !!halt(), async (runDir) => {
        const r = await readJson<{ costUsd?: number }>(join(runDir, "run.json"));
        cost += r?.costUsd ?? 0;
        c.spentUsd += r?.costUsd ?? 0;
        await save();
      }, params.parallel ?? 1);
      if (v) {
        c.verify = { passed: v.verdict.passed, total: v.verdict.total, done: v.verdict.done, alerts: v.alerts.length, costUsd: cost };
        printResult(vdir, v);
      }
    } else if (params.verify > 0) {
      c.reason += `；${halt()}，没有验证`;
    }
    c.state = stopRequested ? "stopped" : "done";
  } catch (err) {
    c.state = "failed";
    c.reason = (err as Error).message.slice(0, 500);
    throw err;
  } finally {
    c.endedAt = now();
    await save();
    console.log(`\n━━ 训练${c.state === "done" ? "结束" : c.state === "stopped" ? "已停止" : "出错"}：${c.reason ?? ""} · 花费 ${money(c.spentUsd)} ━━`);
    for (const s of config.steps) {
      const r = s.act ? `（已学 ${learned[s.id]}/${MAX_STEP_ROUNDS} 轮）` : "";
      const t = s.act ? aiTrend(history, s.id) : "";
      const note = notes.get(s.id);
      console.log(`  ${s.name}：${LABEL_TEXT[states[s.id]]}${r}${t ? ` · 调用 AI 每局 ${t} 次` : ""}${note ? ` · ${note}` : ""}`);
    }
    console.log(`报告：${join(dir, "report.html")}`);
    console.log(`\n━━ 下一步 ━━\n${nextSteps(c, config.steps, states, learned, history).map((l) => `  ${l}`).join("\n")}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
