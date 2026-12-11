/**
 * 拿知识跑（npm run g -- play）、训练的练习：用当前知识（只读）跑一个目标 N 局，汇总成报告。
 *   play：人看着验证；上线前加 --publish，汇总写进 knowledge/ 作为上线证据；上线后反复 play 就是线上回归（只留记录，不改任何东西）。
 *         跑法、判定、报告都一样，区别只在结果记到哪
 *   练习：训练每一轮开着回放跑几局，衡量调用 AI 的情况，按步骤判定掌握了没有（judgeSteps）。以前的训练是提炼之后的自测。
 *
 * 用法：
 *   npx tsx src/train/verify.ts <appId> <goalId> [--runs 1] [--publish] [--max-steps N] [--max-cost USD]
 *   npx tsx src/train/verify.ts --report <目录>      只重新生成报告（不跑局）
 *
 * play 在 runs/<appId>/<goalId>/play/<时间>/，加 --publish 的在 sessions/<时间>-verify/（管理页面的「验证」列读它）；
 * 训练的验证在 train/<时间>/verify/，练习在 train/<时间>/round-<n>/practice/；以前的线上回归在 regress/<时间>/（都不提交）：
 *   <时间>-run/     每一局（和 npm run g -- play 的局一样，有自己的 report.html）
 *   summary.json    机器可读的汇总
 *   report.html     报告：结论 → 异常提示 → 每一步 → 每一局
 * 最近一次验证的汇总另存一份到 knowledge/<appId>/<goalId>/verify.json（提交）：上线证据，换一台机器也看得到。练习不存。
 *
 * 结论：N 局全部完成才算完成。
 * 异常提示：有回放脚本、标成"可回放"的步骤调用了 AI，说明画面和训练时不一样了，游戏可能更新了。
 * 步骤的标签来自 knowledge/<appId>/<goalId>/status.json（训练生成）；没有这个文件时所有步骤都按"可回放"处理。
 *
 * 按 Ctrl+C：当前这一局照常收尾（main.ts 自己处理），不再跑后面的局，照常写报告。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../config.js";
import { goalKnowledgeDir, ROOT_DIR, RUNS_DIR, runsDir } from "../paths.js";
import { describeSuccess } from "../success.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 按可选字段读 */
type Json = any;

/** 训练给每一步的最终状态（status.json）；没有时按 replayable 处理 */
export type StepLabel = "replayable" | "needs-ai" | "unlearned";
/** 训练中的步骤状态：learning 还在学 */
export type StepState = StepLabel | "learning";

export const LABEL_TEXT: Record<StepState, string> = { replayable: "可回放", "needs-ai": "需要 AI", unlearned: "未掌握", learning: "学习中" };

/** 跑局的用途（main.ts --purpose） */
export type Purpose = "practice" | "explore" | "selftest" | "verify" | "regress" | "online";

/** 成批跑局的用途：verify 发布（上线证据）、play 拿知识跑、practice 训练的练习局；selftest 以前的自测、regress 以前的线上回归（只为重新生成旧报告） */
export type BatchPurpose = "verify" | "practice" | "selftest" | "regress" | "play";
export const BATCH_TEXT: Record<BatchPurpose, string> = { verify: "上线验证", practice: "练习", selftest: "自测", regress: "线上回归", play: "跑局" };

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
  /** 按游戏脚本执行的步、这一步有没有游戏脚本（以前的局没有） */
  scriptSteps: number;
  hasScript: boolean;
  /** 调用了 AI 的帧；why：回放为什么没接住（早期的局没有） */
  aiFrames: { frame: number; screen: string; why?: string }[];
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
  /** 验证、自测还是线上回归（早期的汇总没有这个字段，是验证） */
  purpose?: BatchPurpose;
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

/** 一局怎么跑：slot 是并行时的窗口位置（从 0 起，并行时才有）；tag 是并行时日志每行的前缀 */
export interface PlayOpts {
  slot?: number;
  tag?: string;
}

/** 给一局分一个目录名：<时间>-run，并行时加槽位号（<时间>-<槽位>-run），同一秒开的几局不会撞名；前 15 个字符仍是时间 */
function newRunDir(dir: string, slot?: number): string {
  const base = `${timestamp()}${slot === undefined ? "" : `-${slot + 1}`}`;
  for (let i = 0; ; i++) {
    const p = join(dir, `${base}${i ? `-${i}` : ""}-run`);
    if (!existsSync(p)) return p;
  }
}

/**
 * 跑一局（子进程、新账号），产物在 runDir（dir/<时间>-run/，目录名由这里定好传给 main.ts，并行时也认得出是哪一局）。
 * 子进程和本进程同一个进程组：终端按 Ctrl+C、管理页面停止任务时它也收到 SIGINT，自己收尾。
 * 有 tag 时（并行）子进程的输出逐行加上前缀再打出来，几局的日志才分得清。
 */
export function playOne(
  appId: string,
  goalId: string,
  dir: string,
  purpose: Purpose,
  extra: string[] = [],
  opts: PlayOpts = {},
): Promise<{ code: number | null; runDir: string }> {
  const runDir = newRunDir(dir, opts.slot);
  const args = [join(ROOT_DIR, "src/main.ts"), appId, goalId, "--run-dir", runDir, "--purpose", purpose, ...extra];
  if (opts.slot !== undefined) args.push("--slot", String(opts.slot));
  return new Promise((done) => {
    if (!opts.tag) {
      const child = spawn("npx", ["tsx", ...args], { cwd: ROOT_DIR, stdio: "inherit" });
      child.on("close", (code) => done({ code, runDir }));
      return;
    }
    // 输出接成管道后子进程看不到终端：终端支持颜色就让它照常带颜色
    const env = { ...process.env, ...(process.stdout.isTTY && !process.env.NO_COLOR ? { FORCE_COLOR: "1" } : {}) };
    const child = spawn("npx", ["tsx", ...args], { cwd: ROOT_DIR, stdio: ["inherit", "pipe", "pipe"], env });
    const pipe = (from: NodeJS.ReadableStream, to: NodeJS.WriteStream) => {
      let buf = "";
      from.setEncoding("utf8");
      from.on("data", (chunk: string) => {
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop()!;
        for (const l of lines) to.write(`${opts.tag} ${l}\n`);
      });
      from.on("end", () => buf && to.write(`${opts.tag} ${buf}\n`));
    };
    pipe(child.stdout!, process.stdout);
    pipe(child.stderr!, process.stderr);
    child.on("close", (code) => done({ code, runDir }));
  });
}

/** 并行时每个窗口错开启动的间隔 */
const STAGGER_MS = 5_000;

/**
 * 跑 n 局，最多 parallel 局同时跑（每局一个浏览器窗口，按槽位并排摆开）。stopped() 为真就不再开新局，已经在跑的照常收尾。
 * 每局跑完调用 onRun（一个接一个调用，不会同时进去：里面常要存同一个文件）。并行时花费要等局跑完才知道，超预算最多多跑 parallel - 1 局。
 */
export async function playRuns(
  appId: string,
  goalId: string,
  dir: string,
  n: number,
  purpose: Purpose,
  extra: string[],
  parallel: number,
  stopped: () => boolean,
  onRun?: (runDir: string, code: number | null) => void | Promise<void>,
  label = (i: number) => `第 ${i}/${n} 局`,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  const width = Math.max(1, Math.min(parallel, n));
  let next = 1;
  let queue = Promise.resolve();
  const worker = async (slot: number) => {
    while (next <= n && !stopped()) {
      const i = next++;
      const tag = width > 1 ? `[${i}]` : undefined;
      console.log(`\n━━ ${label(i)}${tag ? `（并行 ${width} 局，日志前缀 ${tag}）` : ""} ━━`);
      const { code, runDir } = await playOne(appId, goalId, dir, purpose, extra, width > 1 ? { slot, tag } : {});
      if (code !== 0) console.log(`${label(i)}异常退出（退出码 ${code}）`);
      if (!existsSync(runDir) || !onRun) continue;
      queue = queue.then(() => onRun(runDir, code));
      await queue;
    }
  };
  // 错开几秒再开下一个窗口：几个浏览器同时启动、同时加载游戏，容易一起超时
  await Promise.all(Array.from({ length: width }, (_, slot) => new Promise((r) => setTimeout(r, slot * STAGGER_MS)).then(() => worker(slot))));
}

/** 目录下的局 */
export async function runDirsIn(dir: string): Promise<string[]> {
  return existsSync(dir) ? (await readdir(dir)).filter((d) => d.endsWith("-run")).sort() : [];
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
  // 训练中途的 learning 不算标签（按可回放处理）
  for (const [id, v] of Object.entries<Json>(st.steps)) if (v?.state in LABEL_TEXT && v.state !== "learning") out[id] = v.state;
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
        scriptSteps: s?.scriptSteps ?? 0,
        hasScript: !!s?.hasScript,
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
      if (!s.reached || !d.act || !(s.hasReplay || s.hasScript) || d.label !== "replayable" || s.llmCalls === 0) continue;
      alerts.push({
        run: r.dir,
        stepId: d.id,
        stepName: d.name,
        frames: s.aiFrames,
        text: `「${d.name}」有回放脚本，但调用了 ${s.llmCalls} 次 AI：画面和训练时不一样，游戏可能更新了，建议重新训练`,
      });
    }
  }
  return alerts;
}

/** 验证目录在 runs/<appId>/<goalId>/ 下（sessions/<时间>-verify、train/<时间>/verify、regress/<时间> 等）：局都没写出 run.json 时从路径取 appId、goalId */
function idsFromPath(verifyDir: string): { appId: string; goalId: string } {
  const rel = relative(RUNS_DIR, resolve(verifyDir));
  const [appId, goalId] = rel.split(sep);
  if (rel.startsWith("..") || !appId || !goalId) throw new Error(`${verifyDir} 里没有局，也不在 ${RUNS_DIR}/<appId>/<goalId>/ 下，不知道是哪个目标`);
  return { appId, goalId };
}

export async function summarize(verifyDir: string, planned: number | null, purpose: BatchPurpose = "verify"): Promise<VerifySummary> {
  const dirs = await runDirsIn(verifyDir);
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
    purpose,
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
  const how = !d.act ? "只等上报" : s.llmCalls ? `AI ${s.llmCalls} 次` : s.hasScript ? "游戏脚本" : s.hasReplay ? "回放" : "";
  return `<td class="${s.ok ? "ok" : "bad"}" title="${esc(s.reason)}">${s.ok ? "✓" : "✗"} <span class="dim">${esc(how)}</span></td>`;
}

export function renderReport(v: VerifySummary): string {
  const { done, passed, total } = v.verdict;
  const what = BATCH_TEXT[v.purpose ?? "verify"];
  const verdict = done ? `完成` : `未完成`;
  const ratio = total > 1 || !done ? `（${passed}/${total} 局完成）` : "";
  const notes: string[] = [];
  if (v.planned !== null && total < v.planned) notes.push(`计划跑 ${v.planned} 局，实际跑了 ${total} 局（中途停止）。`);
  if (!v.hasStatus) notes.push("这个目标还没有训练出的步骤标签（status.json），所有步骤都按\"可回放\"处理。");
  const noReplay = v.steps.filter((d, i) => d.act && v.runs.some((r) => r.goalSteps[i].reached && !r.goalSteps[i].hasReplay && !r.goalSteps[i].hasScript));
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
          const how = !d.act
            ? "只等上报"
            : s.hasScript
              ? `游戏脚本 ${s.scriptSteps} 步 · AI ${s.llmCalls} 次`
              : `回放 ${s.replaySteps} 步 · AI ${s.llmCalls} 次${s.hasReplay ? "" : "（无回放脚本）"}`;
          // 调用了 AI 的帧：回放接不住的地方，点进这一局的回放看
          const ai = s.aiFrames.length
            ? `<div class="aiframes">` +
              s.aiFrames
                .map((f) => `<a href="${esc(r.dir)}/report.html#s${f.frame}" title="${esc(f.why ?? "")}">#${f.frame} ${esc(f.screen)}${f.why ? `<span class="dim">（${esc(f.why)}）</span>` : ""}</a>`)
                .join("") +
              `</div>`
            : "";
          return (
            `<tr><td>${i + 1}. ${esc(d.name)}</td><td class="${s.ok ? "ok" : "bad"}">${s.ok ? "✓" : "✗"} ${esc(s.reason)}</td>` +
            `<td>${s.steps} 步 · ${s.minutes} 分钟 · $${s.costUsd}</td><td>${esc(how)}${ai}</td><td>${eventList(s.events)}</td></tr>`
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
<title>${what} ${esc(v.appId)} / ${esc(v.goalId)}：${verdict}</title>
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
.aiframes{margin-top:4px;font-size:12px;max-height:160px;overflow:auto}.aiframes a{display:block;color:inherit}
.ev{font-size:12px;font-family:Menlo,monospace;background:var(--bg);border-radius:3px;padding:0 4px;white-space:nowrap}
a{color:inherit}
</style>
</head>
<body>
<main>
<h1>${what}报告：${esc(v.appId)} / ${esc(v.goalId)}（${esc(v.goalName)}）</h1>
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

/** 写 summary.json、report.html；验证的另存 knowledge/<appId>/<goalId>/verify.json（练习、线上回归不存） */
export async function writeVerifyReport(verifyDir: string, planned: number | null, purpose: BatchPurpose = "verify"): Promise<VerifySummary> {
  const v = await summarize(verifyDir, planned, purpose);
  await writeFile(join(verifyDir, "summary.json"), JSON.stringify(v, null, 2) + "\n");
  await writeFile(join(verifyDir, "report.html"), renderReport(v));
  if (purpose === "verify") await publishVerify(verifyDir, v);
  return v;
}

export interface StepJudgement {
  id: string;
  state: StepState;
  /** 判定依据（给人看） */
  note: string;
}

/**
 * 按练习结果判定每一步（训练每一轮之后）：
 *   不调用 AI 的步骤（act: false）            → replayable（不用学）
 *   每一局都走到、都成功、都没调用 AI          → replayable（掌握了）
 *   否则：不是最后一轮 → learning（下一轮接着学）
 *         最后一轮：每一局都成功（用了 AI）    → needs-ai；有失败或没走到 → unlearned
 * 已经 replayable 的步骤，走到的局都成功、都没调用 AI 就保持（前面的步骤失败导致没走到的局不怪它）。
 */
/** last：这一轮是不是这一步的最后一轮（学满了，要给最终判定）；可以按步骤给 */
export function judgeSteps(v: VerifySummary, prev: Record<string, StepState>, last: boolean | ((id: string) => boolean)): StepJudgement[] {
  const isLast = (id: string) => (typeof last === "function" ? last(id) : last);
  return v.steps.map((d, i) => {
    const ss = v.runs.map((r) => r.goalSteps[i]);
    const n = ss.length;
    const reached = ss.filter((s) => s.reached).length;
    const ok = ss.filter((s) => s.ok).length;
    const ai = ss.filter((s) => s.reached && s.llmCalls > 0).length;
    const stat = `${BATCH_TEXT[v.purpose ?? "practice"]} ${n} 局：走到 ${reached}，成功 ${ok}，调用 AI ${ai}`;
    if (!d.act) return { id: d.id, state: "replayable", note: "只等上报，不用学" };
    if (prev[d.id] === "replayable" && reached > 0 && reached < n && ok === reached && ai === 0) {
      return { id: d.id, state: "replayable", note: `${stat}（之前已掌握，走到的局都成功；没走到的不算）` };
    }
    if (n > 0 && reached === n && ok === n && ai === 0) return { id: d.id, state: "replayable", note: stat };
    if (!isLast(d.id)) return { id: d.id, state: "learning", note: stat };
    if (n > 0 && ok === n) return { id: d.id, state: "needs-ai", note: `${stat}：都成功，但离不开 AI` };
    return { id: d.id, state: "unlearned", note: `${stat}：学满轮数仍不稳定` };
  });
}

/** knowledge/<appId>/<goalId>/verify.json：最近一次验证的汇总（提交）。比已有的旧（按汇总时间）才不覆盖 */
export interface PublishedVerify extends VerifySummary {
  /** 验证目录，相对仓库根目录（原始局不提交，只在跑验证的那台机器上有） */
  dir: string;
}

async function publishVerify(verifyDir: string, v: VerifySummary): Promise<void> {
  const path = join(goalKnowledgeDir(v.appId, v.goalId), "verify.json");
  const dir = relative(ROOT_DIR, resolve(verifyDir));
  const prev = await readJson(path);
  // 重新生成旧验证的报告（--report）时 builtAt 是现在：按验证目录的第一局时间比，没有局时按 builtAt
  const startedOf = (x: Json) => x?.runs?.[0]?.dir ?? x?.builtAt ?? "";
  if (prev?.dir && prev.dir !== dir && startedOf(prev) > startedOf(v)) return;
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
      publish: { type: "boolean", default: false },
      "max-steps": { type: "string" },
      "max-cost": { type: "string" },
      // 对比用：不认引导标识（手指图标），原样传给每一局
      "no-guides": { type: "boolean", default: false },
      // 默认 CPU 核数；实际同时跑的局数不超过 --runs
      parallel: { type: "string", default: String(availableParallelism()) },
      report: { type: "string" },
    },
  });
  if (values.report) {
    const dir = resolve(values.report);
    const prev = await readJson(join(dir, "summary.json"));
    const v = await writeVerifyReport(dir, prev?.planned ?? null, prev?.purpose ?? "verify");
    printResult(dir, v);
    return;
  }
  const [appId, goalId] = positionals;
  const n = Number(values.runs);
  const parallel = Number(values.parallel);
  if (!appId || !goalId || !Number.isInteger(n) || n < 1 || !Number.isInteger(parallel) || parallel < 1) {
    console.error(
      "用法：npm run g -- play <appId> <goalId> [--runs 1] [--parallel CPU 核数] [--publish] [--max-steps N] [--max-cost USD] [--no-guides]\n      npx tsx src/train/verify.ts --report <目录>",
    );
    process.exit(1);
  }
  await loadConfig(appId, goalId); // 先校验配置和 goalId
  const purpose: BatchPurpose = values.publish ? "verify" : "play";
  const dir = values.publish ? join(runsDir(appId, goalId, "sessions"), `${timestamp()}-verify`) : join(runsDir(appId, goalId, "play"), timestamp());
  await mkdir(dir, { recursive: true });
  const extra: string[] = [];
  if (values["max-steps"]) extra.push("--max-steps", values["max-steps"]);
  if (values["max-cost"]) extra.push("--max-cost", values["max-cost"]);
  if (values["no-guides"]) extra.push("--no-guides");

  let stop = false;
  process.on("SIGINT", () => {
    if (stop) process.exit(1);
    stop = true;
    console.log("\n收到 Ctrl+C：这一局收尾后不再跑后面的局（再按一次立即退出）");
  });
  const v = await playBatch(appId, goalId, dir, n, purpose, extra, () => stop, undefined, parallel);
  if (!v) {
    console.error(`没有跑出任何一局：${dir}`);
    process.exit(1);
  }
  printResult(dir, v);
}

/** 跑 n 局（最多 parallel 局同时跑；stopped() 为真就不再开新局），写报告；一局都没跑出来返回 null */
export async function playBatch(
  appId: string,
  goalId: string,
  dir: string,
  n: number,
  purpose: BatchPurpose,
  extra: string[],
  stopped: () => boolean,
  onRun?: (runDir: string) => void | Promise<void>,
  parallel = 1,
): Promise<VerifySummary | null> {
  const what = BATCH_TEXT[purpose];
  await playRuns(appId, goalId, dir, n, purpose === "play" ? "online" : purpose, extra, parallel, stopped, onRun, (i) => `${what}第 ${i}/${n} 局`);
  if (!(await runDirsIn(dir)).length) return null;
  return writeVerifyReport(dir, n, purpose);
}

export function printResult(dir: string, v: VerifySummary): void {
  const { done, passed, total } = v.verdict;
  const what = BATCH_TEXT[v.purpose ?? "verify"];
  console.log(`\n━━ ${what}结果：${done ? "完成" : "未完成"}（${passed}/${total} 局完成）━━`);
  for (const [i, d] of v.steps.entries()) {
    const ok = v.runs.filter((r) => r.goalSteps[i].ok).length;
    console.log(`  ${i + 1}. ${d.name}：${ok}/${total}`);
  }
  for (const a of v.alerts) console.log(`  ⚠ ${a.run}：${a.text}`);
  console.log(`报告：${join(dir, "report.html")}`);
  if (v.purpose === "verify") {
    console.log(
      done && total >= 3 && !v.alerts.length
        ? `已写入 knowledge/${v.appId}/${v.goalId}/verify.json：可以上线，提交 games/ 和 knowledge/ 即发布`
        : `已写入 knowledge/${v.appId}/${v.goalId}/verify.json；上线要求至少 3 局全部完成、没有异常`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
