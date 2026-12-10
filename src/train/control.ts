/**
 * 训练（npm run g -- train）：一个目标反复"探索 → 提炼 → 自测"，直到每一步都有了最终状态，最后验证。设计见 docs/pretrain-verify.md §3。
 *
 * 用法：
 *   npx tsx src/train/control.ts <appId> <goalId> [--rounds 3] [--explore 2] [--selftest 2] [--verify 3] [--budget 30] [--fresh]
 *   npx tsx src/train/control.ts --report <训练目录>      只重新生成训练报告
 *
 *   --rounds    最多几轮（每轮：探索 --explore 局 → 提炼 → 自测 --selftest 局）
 *   --verify    训练结束后验证几局（0 不验证）
 *   --budget    整个训练的花费上限（等价美元，含提炼和配置建议），超了就不再跑新的局
 *   --fresh     不沿用上次训练的结果，所有步骤从头学（默认上次已掌握的步骤直接回放）
 *
 * 每一步的状态：learning 学习中 → replayable 可回放（自测每一局都成功、都没调用 AI）
 *   轮数用完还没掌握的：自测都成功但用了 AI → needs-ai 需要 AI；否则 → unlearned 未掌握
 *   不调用 AI 的步骤（act: false）不用学，直接算可回放。
 * 全部步骤都可回放、轮数用完、超预算、收到停止（Ctrl+C / 管理页面）就结束。
 *
 * 数据都在 runs/<appId>/<goalId>/train/<时间>/（不提交，路径见 paths.ts）：
 *   control.json            参数、进程、每一轮的结果、每一步的状态、花费（管理页面读它）
 *   round-<n>/explore/      探索局
 *   round-<n>/selftest/     自测局 + summary.json、report.html
 *   verify/                 最终验证（同 npm run g -- verify）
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
import { runRound, type RoundCtx, type RoundRecord } from "./iterate.js";
import { judgeSteps, LABEL_TEXT, playBatch, printResult, type StepJudgement, type StepState, type VerifySummary } from "./verify.js";

export interface TrainParams {
  rounds: number;
  explore: number;
  selftest: number;
  verify: number;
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
  steps: Record<string, { state: StepState; note: string }>;
}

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

function stateCell(j: StepJudgement | undefined): string {
  if (!j) return '<td class="dim">—</td>';
  return `<td class="${STATE_CLASS[j.state]}" title="${esc(j.note)}">${LABEL_TEXT[j.state]}</td>`;
}

export function renderTrainReport(c: TrainControl): string {
  const stateText =
    c.state === "running" ? (crashed(c) ? "异常退出" : "训练中") : c.state === "done" ? "已结束" : c.state === "stopped" ? "已停止" : "出错";
  const head =
    `<tr><th>轮</th><th>探索</th><th>提炼</th><th>自测</th><th>花费</th>` +
    c.steps.map((s) => `<th title="${esc(s.id)}">${esc(s.name)}</th>`).join("") +
    `</tr>`;
  const rows = c.rounds
    .map((r) => {
      const ex = r.explore
        ? `${r.explore.ok}/${r.explore.runs} 局成功` +
          (r.explore.dirs.length
            ? `<div class="runs">${r.explore.dirs.map((d, i) => `<a href="round-${r.n}/explore/${esc(d)}/report.html">${i + 1}</a>`).join(" ")}</div>`
            : "") +
          (r.replayed.length ? `<div class="dim">回放：${esc(r.replayed.join("、"))}</div>` : "")
        : "—";
      const di = r.distill ? (r.distill.ok ? `知识 ${esc(r.distill.version)}` : '<span class="bad">没有成功的步骤，没生成</span>') : "—";
      const st = r.selftest ? `<a href="round-${r.n}/selftest/report.html">${r.selftest.passed}/${r.selftest.total} 局完成</a>` : "—";
      const cost = (r.explore?.costUsd ?? 0) + (r.distill?.costUsd ?? 0) + (r.selftest?.costUsd ?? 0);
      const by = new Map((r.steps ?? []).map((j) => [j.id, j]));
      return `<tr><td>${r.n}</td><td>${ex}</td><td>${di}</td><td>${st}</td><td>${money(cost)}</td>${c.steps.map((s) => stateCell(by.get(s.id))).join("")}</tr>`;
    })
    .join("");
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
<div class="meta" ${c.legacy ? "hidden" : ""}>参数：最多 ${p.rounds} 轮 · 每轮探索 ${p.explore} 局、自测 ${p.selftest} 局 · 验证 ${p.verify} 局${p.fresh ? " · 从头学" : ""}${c.inherited.length ? ` · 沿用已掌握：${esc(c.inherited.join("、"))}` : ""}</div>
${c.legacy ? `<p class="warn">${esc(c.legacy)}</p>` : ""}
<h2>每一轮</h2>
<table>${head}${rows || `<tr><td colspan="${5 + c.steps.length}" class="dim">还没有</td></tr>`}</table>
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
      rounds: { type: "string", default: "3" },
      explore: { type: "string", default: "2" },
      selftest: { type: "string", default: "2" },
      verify: { type: "string", default: "3" },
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
      "用法：npx tsx src/train/control.ts <appId> <goalId> [--rounds 3] [--explore 2] [--selftest 2] [--verify 3] [--budget 30] [--fresh]\n" +
        "      npx tsx src/train/control.ts --report <训练目录>",
    );
    process.exit(1);
  }
  const params: TrainParams = {
    rounds: int(values.rounds, "rounds", 1),
    explore: int(values.explore, "explore", 1),
    selftest: int(values.selftest, "selftest", 1),
    verify: int(values.verify, "verify", 0),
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
      steps: Object.fromEntries(config.steps.map((s) => [s.id, { state: states[s.id], note: notes.get(s.id) ?? "" }])),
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

  try {
    const notes = new Map<string, string>();
    let lastSelftest: VerifySummary | null = null;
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
        params,
        halt,
        save,
        spend: async (usd) => {
          c.spentUsd += usd;
          await save();
        },
      };
      const v = await runRound(ctx, rec, states, n === params.rounds);
      rec.endedAt = now();
      if (rec.distill?.version) version = rec.distill.version;
      if (v && rec.steps) {
        lastSelftest = v;
        states = Object.fromEntries(rec.steps.map((j) => [j.id, j.state]));
        for (const j of rec.steps) notes.set(j.id, j.note);
        await writeStatus(n, !learning().length, notes, version);
      }
      await save();
    }

    if (stopRequested) {
      c.state = "stopped";
      c.reason = "收到停止";
      return;
    }
    // 结束：还在学的步骤定下最终状态
    const left = learning();
    const budgetHit = halt();
    if (left.length) {
      const judged = lastSelftest ? judgeSteps(lastSelftest, states, true) : [];
      for (const s of left) {
        const j = judged.find((x) => x.id === s.id);
        states[s.id] = j?.state ?? "unlearned";
        notes.set(s.id, j?.note ?? "没有自测结果（探索一步都没成功，或中途停下）");
      }
    }
    c.final = config.steps.map((s) => ({ id: s.id, state: states[s.id], note: notes.get(s.id) ?? (s.act ? "" : "只等上报，不用学") }));
    await writeStatus(c.rounds.length, true, notes, version);
    c.reason = budgetHit ?? (left.length ? `${params.rounds} 轮用完，${left.length} 步没有掌握` : "所有步骤都可回放");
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
      });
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
    for (const s of config.steps) console.log(`  ${s.name}：${LABEL_TEXT[states[s.id]]}`);
    console.log(`报告：${join(dir, "report.html")}`);
    console.log("确认无误后提交 knowledge/ 即发布（含 status.json、verify.json）。");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
