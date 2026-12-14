/**
 * 并行多试：同一条漏洞同时开几份独立的副本各修各的，谁先通过验收就用谁的，其余的停掉。
 *
 * 弱一点的模型修同一个洞，这次成、下次不成是常事；一次不到一美元，串行重试又慢。几份同时修，时间只花一份。
 *
 * 每份副本是 temp/train-attempts/<时间>-<k>/：src/、games/、autoscripts/<app>/ 复制一份，node_modules、runs、.env 链回原处。
 * 子进程从副本的 src/ 跑（src/train/attempt.ts），所以它读写的脚本、模板、hints 都是副本里的，互不干扰，类型检查、模板匹配也各占一个核。
 * 赢的那份把 autoscripts/<app>/ 和 hints 整份搬回来（它在副本里已经过了和平时一样的验收）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { emptyUsage, type Usage } from "../llm/client.js";
import type { RunResult } from "../llm/loop.js";
import { autoScriptDir, gameHintsPath, ROOT_DIR } from "../paths.js";
import type { AttemptJob } from "./attempt.js";
import type { FixOptions, FixOutcome } from "./fix.js";

const exists = (p: string) =>
  readFile(p).then(
    () => true,
    () => false,
  );

async function makeSandbox(dir: string, app: string): Promise<void> {
  await mkdir(join(dir, "autoscripts"), { recursive: true });
  await cp(join(ROOT_DIR, "src"), join(dir, "src"), { recursive: true });
  await cp(join(ROOT_DIR, "games"), join(dir, "games"), { recursive: true });
  for (const f of ["tsconfig.json", "package.json"]) await cp(join(ROOT_DIR, f), join(dir, f));
  await cp(autoScriptDir(app), join(dir, "autoscripts", app), { recursive: true });
  // 本身可能已经是链接（副本里再开副本）：链到真正的位置
  for (const f of ["node_modules", "runs", ".env"]) {
    const real = await realpath(join(ROOT_DIR, f)).catch(() => null);
    if (real) await symlink(real, join(dir, f));
  }
}

/** 会话记录里记着到当时为止的花费：被停掉的那几份也算得出花了多少 */
async function usageOf(transcript: string): Promise<{ usage: Usage; turns: number }> {
  try {
    const t = JSON.parse(await readFile(transcript, "utf8"));
    return { usage: { ...emptyUsage(), ...t.usage }, turns: (t.messages ?? []).filter((m: { role: string }) => m.role === "assistant").length };
  } catch {
    return { usage: emptyUsage(), turns: 0 };
  }
}

export interface RaceResult extends FixOutcome {
  /** 一共开了几份、赢的是第几份（都没过是 null） */
  attempts: number;
  winner: number | null;
}

/** 同时开 n 份修同一条漏洞；o.transcript 是会话记录的前缀（每份加 -a<k>.json），o.maxCostUsd 是每一份的上限 */
export async function raceFix(o: FixOptions, n: number): Promise<RaceResult> {
  const log = o.log ?? console.log;
  const { ctx } = o;
  const root = join(ROOT_DIR, "temp", "train-attempts");
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const prefix = o.transcript.replace(/\.json$/, "");
  const runs = await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const k = i + 1;
      const dir = join(root, `${stamp}-${k}`);
      await makeSandbox(dir, ctx.app);
      const job: AttemptJob = {
        app: ctx.app,
        goal: ctx.goal,
        runDirs: ctx.runDirs,
        demos: ctx.demos,
        hole: o.hole,
        transcript: `${prefix}-a${k}.json`,
        maxTurns: o.maxTurns,
        maxCostUsd: o.maxCostUsd,
        previous: o.previous ?? [],
        out: join(dir, "outcome.json"),
      };
      await writeFile(join(dir, "job.json"), JSON.stringify(job));
      return { k, dir, job, child: null as ChildProcess | null, outcome: null as FixOutcome | null, done: false };
    }),
  );
  log(`【并行】同时开 ${n} 份修这条漏洞，谁先通过用谁的`);

  let winner: (typeof runs)[number] | null = null;
  try {
    await new Promise<void>((resolveAll) => {
      let left = runs.length;
      for (const r of runs) {
        const child = spawn(process.execPath, ["--import", "tsx", join(r.dir, "src", "train", "attempt.ts"), join(r.dir, "job.json")], {
          cwd: r.dir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        r.child = child;
        for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream! }).on("line", (line) => log(`[试 ${r.k}] ${line}`));
        child.on("close", async () => {
          r.done = true;
          r.outcome = await readFile(r.job.out, "utf8")
            .then((s) => JSON.parse(s) as FixOutcome)
            .catch(() => null);
          if (!winner && r.outcome && !r.outcome.restored && r.outcome.changed) {
            winner = r;
            log(`【并行】第 ${r.k} 份通过了验收，停掉其余的`);
            for (const other of runs) if (other !== r && !other.done) other.child?.kill("SIGTERM");
          }
          if (--left === 0) resolveAll();
        });
      }
    });

    const usage = emptyUsage();
    let turns = 0;
    for (const r of runs) {
      const u = r.outcome ? { usage: r.outcome.result.usage, turns: r.outcome.result.turns } : await usageOf(r.job.transcript);
      turns += u.turns;
      usage.inputTokens += u.usage.inputTokens;
      usage.outputTokens += u.usage.outputTokens;
      usage.cacheReadTokens += u.usage.cacheReadTokens;
      usage.cacheWriteTokens += u.usage.cacheWriteTokens;
      usage.costUsd += u.usage.costUsd;
    }

    const w = winner as (typeof runs)[number] | null;
    if (w?.outcome) {
      // 把赢的那份搬回来：脚本、模板、用例（含它标的争议）、hints
      await rm(autoScriptDir(ctx.app), { recursive: true, force: true });
      await cp(join(w.dir, "autoscripts", ctx.app), autoScriptDir(ctx.app), { recursive: true });
      const hints = join(w.dir, "games", `${ctx.app}.hints.md`);
      if (await exists(hints)) await cp(hints, gameHintsPath(ctx.app));
      const result: RunResult = { ...w.outcome.result, turns, usage, reason: `并行 ${n} 份，第 ${w.k} 份通过：${w.outcome.result.reason}` };
      return { ...w.outcome, result, attempts: n, winner: w.k };
    }
    const tried = runs.flatMap((r) => (r.outcome ? [r.outcome] : []));
    const last = tried[tried.length - 1];
    const report = tried.map((t, i) => `第 ${i + 1} 份：${t.check.report}`).join("\n") || "子进程都没跑完";
    const result: RunResult = {
      ok: false,
      reason: `并行 ${n} 份都没通过`,
      turns,
      usage,
      finalText: last?.result.finalText ?? "",
      check: { ok: false, report },
    };
    return { result, check: { ok: false, report }, restored: true, changed: false, disputed: [], attempts: n, winner: null };
  } finally {
    for (const r of runs) {
      if (!r.done) r.child?.kill("SIGTERM");
      await rm(r.dir, { recursive: true, force: true });
    }
  }
}
