/**
 * 验证：用当前知识（只读）跑一个目标 N 局，汇总成最终报告，回答"goal 完成了没有"。
 *
 * 用法：
 *   npx tsx src/verify.ts <appId> <goalId> [--runs N] [--max-steps N] [--max-cost USD]
 *   npx tsx src/verify.ts --report <验证目录>      只重新生成报告（不跑局）
 *
 * 产物在 runs/<appId>/<goalId>/sessions/<时间>-verify/（不提交）：
 *   <时间>-run/     每一局（和 npm start 的局一样，有自己的 report.html）
 *   summary.json    机器可读的汇总
 *   report.html     最终报告：结论 → 异常提示 → 每一步 → 每一局
 * 最近一次验证的汇总另存一份到 knowledge/<appId>/<goalId>/verify.json（提交）：上线证据，换一台机器也看得到。
 *
 * 结论：N 局全部完成才算完成。
 * 异常提示：有回放脚本、没标成"需要 AI"的步骤调用了 AI，说明画面和预训练时不一样了，游戏可能更新了。
 * 步骤的标签来自 knowledge/<appId>/<goalId>/status.json（预训练生成）；没有这个文件时所有步骤都按"可回放"处理。
 *
 * 按 Ctrl+C：当前这一局照常收尾（main.ts 自己处理），不再跑后面的局，照常写报告。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "./config.js";
import { goalKnowledgeDir, ROOT_DIR, runsDir } from "./paths.js";
import { describeSuccess } from "./success.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 按可选字段读 */
type Json = any;

/** 预训练给每一步的状态（status.json）；没有时按 replayable 处理 */
export type StepLabel = "replayable" | "needs-ai" | "unlearned";

const LABEL_TEXT: Record<StepLabel, string> = { replayable: "可回放", "needs-ai": "需要 AI", unlearned: "未掌握" };

export interface StepDef {
  id: string;
  name: string;
  /** 成功条件（文字） */
  success: string;
  act: boolean;
  label: StepLabel;
}

export interface StepRun {
  id: string;
  /** reached：走到了这一步；没走到时其他字段没有意义 */
  reached: boolean;
  ok: boolean;
  reason: string;
  steps: number;
  minutes: number;
  costUsd: number;
  llmCalls: number;
  replaySteps: number;
  hasReplay: boolean;
  aiFrames: { frame: number; screen: string }[];
  events: string[];
}

export interface RunSummary {
  dir: string;
  ok: boolean;
  stopReason: string;
  minutes: number;
  steps: number;
  llmCalls: number;
  costUsd: number;
  level: number | null;
  goalSteps: StepRun[];
}

export interface Alert {
  run: string;
  stepId: string;
  stepName: string;
  frames: { frame: number; screen: string }[];
  text: string;
}

export interface VerifySummary {
  appId: string;
  goalId: string;
  goalName: string;
  builtAt: string;
  /** 跑局时用的知识版本、回放脚本生成时间（取第一局的） */
  knowledge: string | null;
  replayBuiltAt: string | null;
  /** 有没有 status.json（步骤标签） */
  hasStatus: boolean;
  /** 计划跑几局（--report 重新生成时为 null） */
  planned: number | null;
  verdict: { done: boolean; passed: number; total: number };
  steps: StepDef[];
  runs: RunSummary[];
  alerts: Alert[];
}

// ───────────────────────────── 跑局 ─────────────────────────────

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 跑一局（子进程、新账号），产物在 dir 下 */
function playOne(appId: string, goalId: string, dir: string, extra: string[]): Promise<number | null> {
  return new Promise((done) => {
    const child = spawn("npx", ["tsx", join(ROOT_DIR, "src/main.ts"), appId, goalId, "--out", dir, ...extra], {
      cwd: ROOT_DIR,
      stdio: "inherit",
    });
    child.on("close", done);
  });
}

// ───────────────────────────── 汇总 ─────────────────────────────

async function readJson(path: string): Promise<Json | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function loadLabels(appId: string, goalId: string): Promise<Record<string, StepLabel> | null> {
  const st = await readJson(join(goalKnowledgeDir(appId, goalId), "status.json"));
  if (!st?.steps) return null;
  const out: Record<string, StepLabel> = {};
  for (const [id, v] of Object.entries<Json>(st.steps)) if (v?.state in LABEL_TEXT) out[id] = v.state;
  return out;
}

function summarizeRun(dir: string, run: Json | null, steps: StepDef[]): RunSummary {
  const byId = new Map<string, Json>((run?.goalSteps ?? []).map((s: Json) => [s.id, s]));
  // 早期的局 goalSteps 里没有用量和上报：从整局的字段推（只有一步时整局就是这一步）
  const single = steps.length === 1;
  const segs: Json[] = run?.replay?.segments ?? [];
  const fallback = (id: string) => ({
    llmCalls: single ? (run?.llmCalls ?? 0) : 0,
    replaySteps: single ? (run?.replaySteps ?? 0) : 0,
    hasReplay: segs.some((g) => g.goalStep === id) || (single && typeof run?.replay?.steps === "number"),
    events: single ? (run?.reports ?? []).map((r: Json) => r.type) : [],
  });
  return {
    dir: basename(dir),
    ok: typeof run?.stopReason === "string" && run.stopReason.startsWith("成功"),
    stopReason: run?.stopReason || "没有 run.json（可能中途退出）",
    minutes: run?.minutes ?? 0,
    steps: run?.steps ?? 0,
    llmCalls: run?.llmCalls ?? 0,
    costUsd: run?.costUsd ?? 0,
    level: run?.level ?? null,
    goalSteps: steps.map((d) => {
      const s = byId.get(d.id);
      const fb = s && s.hasReplay === undefined ? fallback(d.id) : null;
      return {
        id: d.id,
        reached: !!s,
        ok: !!s?.ok,
        reason: s?.reason ?? "没走到",
        steps: s?.steps ?? 0,
        minutes: s?.minutes ?? 0,
        costUsd: s?.costUsd ?? 0,
        llmCalls: fb?.llmCalls ?? s?.llmCalls ?? 0,
        replaySteps: fb?.replaySteps ?? s?.replaySteps ?? 0,
        hasReplay: fb?.hasReplay ?? !!s?.hasReplay,
        aiFrames: s?.aiFrames ?? [],
        events: fb?.events ?? s?.events ?? [],
      };
    }),
  };
}

/** 可回放的步骤调用了 AI → 游戏可能更新了 */
function findAlerts(runs: RunSummary[], steps: StepDef[]): Alert[] {
  const alerts: Alert[] = [];
  for (const r of runs) {
    for (const [i, s] of r.goalSteps.entries()) {
      const d = steps[i];
      if (!s.reached || !d.act || !s.hasReplay || d.label !== "replayable" || s.llmCalls === 0) continue;
      alerts.push({
        run: r.dir,
        stepId: d.id,
        stepName: d.name,
        frames: s.aiFrames,
        text: `「${d.name}」有回放脚本，但调用了 ${s.llmCalls} 次 AI：画面和预训练时不一样，游戏可能更新了，建议重新预训练`,
      });
    }
  }
  return alerts;
}

/** 验证目录是 runs/<appId>/<goalId>/sessions/<时间>-verify：局都没写出 run.json 时从路径取 appId、goalId */
function idsFromPath(verifyDir: string): { appId: string; goalId: string } {
  const goalDir = dirname(dirname(resolve(verifyDir)));
  return { appId: basename(dirname(goalDir)), goalId: basename(goalDir) };
}

export async function summarize(verifyDir: string, planned: number | null): Promise<VerifySummary> {
  const dirs = (await readdir(verifyDir)).filter((d) => d.endsWith("-run")).sort();
  const raws = await Promise.all(dirs.map((d) => readJson(join(verifyDir, d, "run.json"))));
  const first = raws.find((r) => r?.appId && r?.goalId) ?? { ...idsFromPath(verifyDir) };
  const config: Config = await loadConfig(first.appId, first.goalId);
  const labels = await loadLabels(config.appId, config.goalId);
  const steps: StepDef[] = config.steps.map((s) => ({
    id: s.id,
    name: s.name,
    success: describeSuccess(s.success),
    act: s.act,
    label: labels?.[s.id] ?? "replayable",
  }));
  const runs = dirs.map((d, i) => summarizeRun(join(verifyDir, d), raws[i], steps));
  const passed = runs.filter((r) => r.ok).length;
  return {
    appId: config.appId,
    goalId: config.goalId,
    goalName: config.goalName,
    builtAt: new Date().toISOString(),
    knowledge: first.knowledge?.version ?? null,
    replayBuiltAt: first.replay?.builtAt ?? null,
    hasStatus: labels !== null,
    planned,
    verdict: { done: runs.length > 0 && passed === runs.length, passed, total: runs.length },
    steps,
    runs,
    alerts: findAlerts(runs, steps),
  };
}

// ───────────────────────────── 报告 ─────────────────────────────

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const frameName = (n: number) => String(n).padStart(4, "0");

/** 上报去重计数，保持首次出现的顺序：g_login ×2 */
function eventList(evs: string[]): string {
  const counts = new Map<string, number>();
  for (const e of evs) counts.set(e, (counts.get(e) ?? 0) + 1);
  return [...counts].map(([e, n]) => `<span class="ev">${esc(e)}${n > 1 ? ` ×${n}` : ""}</span>`).join(" ") || '<span class="dim">无</span>';
}

function cell(s: StepRun, d: StepDef): string {
  if (!s.reached) return '<td class="na">没走到</td>';
  const how = !d.act ? "只等上报" : s.llmCalls ? `AI ${s.llmCalls} 次` : s.hasReplay ? "回放" : "";
  return `<td class="${s.ok ? "ok" : "bad"}" title="${esc(s.reason)}">${s.ok ? "✓" : "✗"} <span class="dim">${esc(how)}</span></td>`;
}

export function renderReport(v: VerifySummary): string {
  const { done, passed, total } = v.verdict;
  const verdict = done ? `完成` : `未完成`;
  const ratio = total > 1 || !done ? `（${passed}/${total} 局完成）` : "";
  const notes: string[] = [];
  if (v.planned !== null && total < v.planned) notes.push(`计划跑 ${v.planned} 局，实际跑了 ${total} 局（中途停止）。`);
  if (!v.hasStatus) notes.push("这个目标还没有预训练的步骤标签（status.json），所有步骤都按\"可回放\"处理。");
  const noReplay = v.steps.filter((d, i) => d.act && v.runs.some((r) => r.goalSteps[i].reached && !r.goalSteps[i].hasReplay));
  if (noReplay.length) notes.push(`这些步骤没有回放脚本，用 AI 完成，调用 AI 不算异常：${noReplay.map((d) => `「${d.name}」`).join("、")}。`);

  const alerts = v.alerts.length
    ? v.alerts
        .map(
          (a) =>
            `<div class="alert"><div><b>${esc(a.run)}</b> · ${esc(a.text)}</div><div class="shots">` +
            a.frames
              .map(
                (f) =>
                  `<a href="${esc(a.run)}/report.html#s${f.frame}" title="#${f.frame} ${esc(f.screen)}"><img loading="lazy" src="${esc(a.run)}/${frameName(f.frame)}.png" alt="">` +
                  `<span>#${f.frame} ${esc(f.screen)}</span></a>`,
              )
              .join("") +
            `</div></div>`,
        )
        .join("")
    : '<p class="ok">无：可回放的步骤都没有调用 AI。</p>';

  const head = `<tr><th>步骤</th><th>成功条件</th><th>标签</th><th>通过</th>${v.runs.map((r, i) => `<th title="${esc(r.dir)}">第 ${i + 1} 局</th>`).join("")}</tr>`;
  const rows = v.steps
    .map((d, i) => {
      const ss = v.runs.map((r) => r.goalSteps[i]);
      const reached = ss.filter((s) => s.reached).length;
      const ok = ss.filter((s) => s.ok).length;
      return (
        `<tr><td><b>${i + 1}. ${esc(d.name)}</b> <span class="dim">${esc(d.id)}</span></td><td>${esc(d.success)}</td>` +
        `<td>${d.act ? LABEL_TEXT[d.label] : '<span class="dim">不调用 AI</span>'}</td>` +
        `<td class="${ok === total ? "ok" : "bad"}">${ok}/${total}${reached < total ? ` <span class="dim">（${total - reached} 局没走到）</span>` : ""}</td>` +
        ss.map((s) => cell(s, d)).join("") +
        `</tr>`
      );
    })
    .join("");

  const runCards = v.runs
    .map((r, k) => {
      const lines = r.goalSteps
        .map((s, i) => {
          const d = v.steps[i];
          if (!s.reached) return `<tr class="na"><td>${i + 1}. ${esc(d.name)}</td><td colspan="5">没走到</td></tr>`;
          const how = !d.act ? "只等上报" : `回放 ${s.replaySteps} 步 · AI ${s.llmCalls} 次${s.hasReplay ? "" : "（无回放脚本）"}`;
          return (
            `<tr><td>${i + 1}. ${esc(d.name)}</td><td class="${s.ok ? "ok" : "bad"}">${s.ok ? "✓" : "✗"} ${esc(s.reason)}</td>` +
            `<td>${s.steps} 步 · ${s.minutes} 分钟 · $${s.costUsd}</td><td>${esc(how)}</td><td>${eventList(s.events)}</td></tr>`
          );
        })
        .join("");
      return (
        `<section class="run"><h3>第 ${k + 1} 局 <a href="${esc(r.dir)}/report.html">${esc(r.dir)}</a> ` +
        `<span class="${r.ok ? "ok" : "bad"}">${esc(r.stopReason)}</span></h3>` +
        `<div class="dim">${r.steps} 步 · AI ${r.llmCalls} 次 · ${r.minutes} 分钟 · $${r.costUsd} · 等级 ${r.level ?? "?"}</div>` +
        `<table><tr><th>步骤</th><th>结果</th><th>用量</th><th>方式</th><th>平台上报</th></tr>${lines}</table></section>`
      );
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>验证 ${esc(v.appId)} / ${esc(v.goalId)}：${verdict}</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2129;--dim:#86909c;--line:#e5e6eb;--ok:#16a34a;--bad:#dc2626;--warn:#d97706}
@media (prefers-color-scheme:dark){:root{--bg:#17181a;--card:#222326;--fg:#e5e6eb;--dim:#8a8f98;--line:#33353a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans",sans-serif}
main{max-width:1200px;padding:20px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}h3{font-size:14px;margin:0 0 4px}
.verdict{font-size:28px;font-weight:700;margin:8px 0}
.ok{color:var(--ok)}.bad{color:var(--bad)}.dim{color:var(--dim)}.na{color:var(--dim)}
.meta{color:var(--dim);font-size:13px}
.note{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 12px;margin:6px 0}
.alert{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--warn);border-radius:6px;padding:10px 12px;margin:8px 0}
.shots{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.shots a{display:flex;flex-direction:column;width:120px;font-size:12px;color:var(--dim);text-decoration:none}
.shots img{width:120px;border-radius:4px;background:#000}
table{border-collapse:collapse;width:100%;background:var(--card);margin-top:6px}
th,td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
td:first-child{white-space:nowrap}
th{font-weight:600;background:var(--bg)}
.run{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;margin:10px 0}
.run table{background:transparent}
.ev{font-size:12px;font-family:Menlo,monospace;background:var(--bg);border-radius:3px;padding:0 4px;white-space:nowrap}
a{color:inherit}
</style>
</head>
<body>
<main>
<h1>验证报告：${esc(v.appId)} / ${esc(v.goalId)}（${esc(v.goalName)}）</h1>
<div class="meta">生成于 ${esc(localTime(v.builtAt))} · 知识版本 ${esc(v.knowledge ?? "未使用")} · 回放脚本 ${esc(v.replayBuiltAt ? localTime(v.replayBuiltAt) : "无")}</div>
<div class="verdict ${done ? "ok" : "bad"}">${verdict}${esc(ratio)}</div>
${notes.map((n) => `<div class="note">${esc(n)}</div>`).join("")}
<h2>异常提示</h2>
${alerts}
<h2>每一步</h2>
<table>${head}${rows}</table>
<h2>每一局</h2>
${runCards || '<p class="dim">没有局。</p>'}
</main>
</body>
</html>
`;
}

export async function writeVerifyReport(verifyDir: string, planned: number | null): Promise<VerifySummary> {
  const v = await summarize(verifyDir, planned);
  await writeFile(join(verifyDir, "summary.json"), JSON.stringify(v, null, 2) + "\n");
  await writeFile(join(verifyDir, "report.html"), renderReport(v));
  await publishVerify(verifyDir, v);
  return v;
}

/** knowledge/<appId>/<goalId>/verify.json：最近一次验证的汇总（提交）。比已有的旧才不覆盖 */
export interface PublishedVerify extends VerifySummary {
  /** 验证目录，相对仓库根目录（原始局不提交，只在跑验证的那台机器上有） */
  dir: string;
}

async function publishVerify(verifyDir: string, v: VerifySummary): Promise<void> {
  const path = join(goalKnowledgeDir(v.appId, v.goalId), "verify.json");
  const dir = relative(ROOT_DIR, resolve(verifyDir));
  const prev = await readJson(path);
  if (prev?.dir && basename(prev.dir) > basename(dir)) return;
  await mkdir(dirname(path), { recursive: true });
  const out: PublishedVerify = { ...v, dir };
  await writeFile(path, JSON.stringify(out, null, 2) + "\n");
}

// ───────────────────────────── 主流程 ─────────────────────────────

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      runs: { type: "string", default: "1" },
      "max-steps": { type: "string" },
      "max-cost": { type: "string" },
      report: { type: "string" },
    },
  });
  if (values.report) {
    const dir = resolve(values.report);
    const prev = await readJson(join(dir, "summary.json"));
    const v = await writeVerifyReport(dir, prev?.planned ?? null);
    printResult(dir, v);
    return;
  }
  const [appId, goalId] = positionals;
  const n = Number(values.runs);
  if (!appId || !goalId || !Number.isInteger(n) || n < 1) {
    console.error("用法：npx tsx src/verify.ts <appId> <goalId> [--runs N] [--max-steps N] [--max-cost USD]\n      npx tsx src/verify.ts --report <验证目录>");
    process.exit(1);
  }
  await loadConfig(appId, goalId); // 先校验配置和 goalId
  const dir = join(runsDir(appId, goalId, "sessions"), `${timestamp()}-verify`);
  await mkdir(dir, { recursive: true });
  const extra: string[] = [];
  if (values["max-steps"]) extra.push("--max-steps", values["max-steps"]);
  if (values["max-cost"]) extra.push("--max-cost", values["max-cost"]);

  let stop = false;
  process.on("SIGINT", () => {
    if (stop) process.exit(1);
    stop = true;
    console.log("\n收到 Ctrl+C：这一局收尾后不再跑后面的局（再按一次立即退出）");
  });
  for (let i = 1; i <= n && !stop; i++) {
    console.log(`\n━━ 验证第 ${i}/${n} 局 ━━`);
    const code = await playOne(appId, goalId, dir, extra);
    if (code !== 0) console.log(`第 ${i} 局异常退出（退出码 ${code}）`);
  }
  if (!existsSync(dir) || !(await readdir(dir)).some((d) => d.endsWith("-run"))) {
    console.error(`没有跑出任何一局：${dir}`);
    process.exit(1);
  }
  printResult(dir, await writeVerifyReport(dir, n));
}

function printResult(dir: string, v: VerifySummary): void {
  const { done, passed, total } = v.verdict;
  console.log(`\n━━ 验证结果：${done ? "完成" : "未完成"}（${passed}/${total} 局完成）━━`);
  for (const [i, d] of v.steps.entries()) {
    const ok = v.runs.filter((r) => r.goalSteps[i].ok).length;
    console.log(`  ${i + 1}. ${d.name}：${ok}/${total}`);
  }
  for (const a of v.alerts) console.log(`  ⚠ ${a.run}：${a.text}`);
  console.log(`报告：${join(dir, "report.html")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
