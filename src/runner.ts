/**
 * 运行器：只按自动脚本跑一局，不调用模型。压测时在机器上多副本运行的就是它（一个副本一个进程）。
 *
 * 用法：
 *   npx tsx src/runner.ts <appId> <goalId> [--max-steps N] [--max-minutes N] [--profile dir] [--keep] [--no-guides]
 *                                         [--purpose online] [--out 目录 | --run-dir 目录] [--slot n]
 *
 * 按 autoscripts/<appId>/<goalId>/script.ts 的规则表走：认出画面就点。脚本接不住（认不出画面、点了一直没反应、
 * 脚本走完了成功条件还没满足、这一步没写脚本）就记下那一帧停下，这一局算没成功；不会去问模型。
 *
 * 这个文件和它引用到的代码不能依赖模型相关的部分（brain.ts、llm/、guard.ts、stuck.ts、@anthropic-ai/sdk）：
 * 运行器要能单独带到别人的机器上，那里没有 key。
 *
 * 产物和 main.ts 的一局同样的格式（NNNN.png、NNNN.json、run.json、report.html），play / train 的报告直接读。
 * 按 Ctrl+C 会在当前这一步做完后停下，并照常写总结。
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { act, describeAction, openGame, scaleAction } from "./browser.js";
import { loadConfig, stepConfig } from "./config.js";
import { frameDiff, grab, regionDiff, waitStable } from "./frames.js";
import { Guides } from "./guide.js";
import { dhash } from "./hash.js";
import type { StepRecord } from "./memory/run.js";
import { autoScriptDir, goalScriptDir, ROOT_DIR, runsDir } from "./paths.js";
import { writeReport } from "./report.js";
import { BIG_CHANGE, NO_CHANGE, POLL_MS, pctText, resultText, timestamp } from "./run-util.js";
import { Game, LOCAL_CHANGE, ScriptStop, type Host, type ScriptFn } from "./script/game.js";
import { loadScript, scriptPath } from "./script/load.js";
import { formatRuleHits } from "./script/rules.js";
import { Templates, templatesDir } from "./script/templates.js";
import { nextAccount, watchSignals, type Report } from "./signals.js";
import { capturePaths, describeSuccess, judge } from "./success.js";

/** 脚本走完了成功条件还没满足：上报可能晚到，再等这么久 */
const END_GRACE_MS = 10_000;

export interface RunnerOptions {
  appId: string;
  goalId: string;
  maxSteps?: number;
  maxMinutes?: number;
  /** 用持久化 profile 继续同一个账号；不给就是新账号 */
  profile?: string;
  /** 结束后不关浏览器 */
  keep?: boolean;
  noGuides?: boolean;
  /** 只记进 run.json */
  purpose?: string;
  /** 这一局的目录建在这个目录下 */
  out?: string;
  /** 这一局的目录就用它 */
  runDir?: string;
  /** 并行时的第几个窗口（从 0 起） */
  slot?: number;
}

export interface RunnerResult {
  ok: boolean;
  stopReason: string;
  outDir: string;
}

/**
 * 这一局该不该交给运行器：目标有 script.ts 就交。
 * 例外：训练局（practice，脚本接不住时要 AI 接一步，train 靠它找漏洞）、探索局（explore）、--no-script（对比用）。
 */
export function usesRunner(appId: string, goalId: string, purpose: string, noScript = false): boolean {
  return !noScript && purpose !== "practice" && purpose !== "explore" && existsSync(scriptPath(goalScriptDir(appId, goalId)));
}

export async function runScripted(opts: RunnerOptions): Promise<RunnerResult> {
  /** 当前这一步的配置（分步目标换步时换成下一步的） */
  let config = await loadConfig(opts.appId, opts.goalId);
  if (opts.maxSteps) config.limits.maxSteps = opts.maxSteps;
  if (opts.maxMinutes) config.limits.maxMinutes = opts.maxMinutes;
  const { maxSteps, maxMinutes } = config.limits;
  const scale = config.browser.scale;
  const purpose = opts.purpose ?? "online";

  const scripts = await loadScript(goalScriptDir(config.appId, config.goalId), config.goalId);
  if (!scripts) throw new Error(`${goalScriptDir(config.appId, config.goalId)} 下没有 script.ts：运行器只跑有自动脚本的目标`);
  const templates = await Templates.load(templatesDir(autoScriptDir(config.appId)));
  const guides = opts.noGuides ? null : await Guides.load(join(autoScriptDir(config.appId), "guides"));

  const parentDir = opts.out ? resolve(opts.out) : runsDir(config.appId, config.goalId, "sessions");
  const outDir = opts.runDir ? resolve(opts.runDir) : join(parentDir, `${timestamp()}-run`);
  await mkdir(outDir, { recursive: true });
  const startedAt = Date.now();

  const multi = config.steps.length > 1;
  const stepLine = (s: (typeof config.steps)[number]) => `${describeSuccess(s.success)}${s.act ? "" : "（不操作，只等上报）"}`;
  console.log(
    `运行器：游戏 ${config.appId}，目标 ${config.goalId}（${config.goalName}）：${multi ? `${config.steps.length} 步` : stepLine(config.steps[0])}。上限：${maxSteps} 步 / ${maxMinutes} 分钟`,
  );
  if (multi) {
    const startText = { none: "", reload: "先刷新页面；", "new-account": "先换新号；" };
    config.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s.id}（${s.name}）：${startText[s.start]}${stepLine(s)}`));
  }
  console.log(`自动脚本：${[...scripts.keys()].join("、")}（${templates.names.length} 个画面模板${guides ? `，引导标识：${guides.names}` : ""}），只按脚本走，不调用模型`);
  console.log(`产物：${outDir}\n`);

  let game = await openGame(config, opts.profile, opts.slot);
  let { page, context } = game;
  const capture = capturePaths(config.steps.map((s) => s.success));
  const onReport = (r: Report) => {
    const vals = Object.entries(r.values ?? {}).map(([k, v]) => `${k}=${v}`);
    console.log(`    【上报】${r.type}${r.level !== null ? `：等级 ${r.level}` : ""}${vals.length ? `（${vals.join("，")}）` : ""}`);
  };
  const signals = watchSignals(context, onReport, capture);
  /** 当前这一步从第几条上报开始 */
  let stepReportStart = 0;
  const judgeStep = () =>
    judge(
      config.success,
      signals.reports.filter((r) => r.account === signals.account),
      signals.reports.slice(stepReportStart),
    );
  /** 已经归到某一步的上报条数 */
  let reportsTaken = 0;
  const takeEvents = () => {
    const ev = signals.reports.slice(reportsTaken).map((r) => r.type);
    reportsTaken = signals.reports.length;
    return ev;
  };

  // 页面守卫：新开的窗口直接关掉
  const guardPopups = () =>
    context.on("page", (p) => {
      if (p !== page) {
        console.log(`    【守卫】关闭弹出窗口 ${p.url()}`);
        p.close().catch(() => {});
      }
    });
  guardPopups();
  const gameUrl = new URL(config.url);
  const onGame = () => {
    const u = new URL(page.url());
    return u.origin === gameUrl.origin && u.pathname === gameUrl.pathname;
  };

  let stopRequested = false;
  let closed = false;
  const onSigint = () => {
    if (stopRequested) process.exit(1);
    stopRequested = true;
    console.log("\n收到 Ctrl+C，这一步做完后停止（再按一次立即退出）");
  };
  process.on("SIGINT", onSigint);
  /** 换新号时系统自己关浏览器，不算「浏览器被关闭」 */
  let switching = false;
  const watchClose = () => {
    const ctx = context;
    ctx.on("close", () => {
      if (ctx === context && !switching) closed = true;
    });
  };
  watchClose();

  let step = 0;
  let stopReason = "";
  let ok = false;
  let frame = await waitStable(page);
  /** 每一步的脚本怎么结束的、每条规则用了几次（第几步 → …） */
  const scriptEnd = new Map<number, string>();
  const scriptRules = new Map<number, Record<string, number>>();
  const nameOf = (n: number) => String(n).padStart(4, "0");
  const writeStep = (n: number, data: object) =>
    writeFile(join(outDir, `${nameOf(n)}.json`), JSON.stringify({ goalStep: config.steps[config.stepIndex].id, ...data }, null, 2));
  /** 记一个新的步：步数加一、存截图、算指纹 */
  const newStep = async (): Promise<{ name: string; hash: string }> => {
    step += 1;
    const name = nameOf(step);
    await writeFile(join(outDir, `${name}.png`), frame.png);
    return { name, hash: await dhash(frame.png) };
  };

  // ── 分步目标：每一步的起点和结果 ──
  let stepStartedAt = startedAt;
  let stepStartStep = 0;
  /** 脚本接不住而停下的帧 */
  let stepMissFrames: { frame: number; why: string }[] = [];
  const stepResults: object[] = [];
  const stepTag = () => `第 ${config.stepIndex + 1}/${config.steps.length} 步「${config.steps[config.stepIndex].name}」`;
  const finishStep = (stepOk: boolean, reason: string) => {
    const st = config.steps[config.stepIndex];
    stepResults.push({
      id: st.id,
      name: st.name,
      ok: stepOk,
      reason,
      steps: step - stepStartStep,
      minutes: Math.round(((Date.now() - stepStartedAt) / 60000) * 10) / 10,
      costUsd: 0,
      llmCalls: 0,
      scriptSteps: step - stepStartStep - stepMissFrames.length,
      hasScript: scripts.has(st.id),
      aiFrames: [],
      missFrames: stepMissFrames,
      events: signals.reports.slice(stepReportStart).map((r) => r.type),
    });
    if (multi) console.log(`    【步骤】${stepTag()} ${reason}`);
  };
  /** 这一局到此为止，没成功 */
  const fail = (reason: string) => {
    finishStep(false, reason);
    stopReason = multi ? `${stepTag()}${reason}` : reason;
  };

  /** 进入第 i 步：换配置，按 start 刷新页面或换新号 */
  const enterStep = async (i: number) => {
    config = stepConfig(config, i);
    const st = config.steps[i];
    stepReportStart = signals.reports.length;
    if (st.start === "reload") {
      console.log("    【步骤】刷新页面");
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    } else if (st.start === "new-account") {
      console.log("    【步骤】换新号：关掉浏览器，用全新的浏览器重新打开游戏");
      switching = true;
      await game.close().catch(() => {});
      nextAccount(signals);
      stepReportStart = signals.reports.length;
      game = await openGame(config, undefined, opts.slot); // 不用 profile：全新的浏览器就是新账号
      ({ page, context } = game);
      watchSignals(context, onReport, capture, signals);
      guardPopups();
      watchClose();
      switching = false;
    }
    stepStartedAt = Date.now();
    stepStartStep = step;
    stepMissFrames = [];
    console.log(`    【步骤】开始${stepTag()}：${stepLine(st)}`);
    frame = await waitStable(page);
  };

  /** 该停下的原因（成功条件以外的：浏览器关了、手动停止、上限）；没有返回 null */
  const limitReason = (): string | null => {
    const minutes = (Date.now() - startedAt) / 60000;
    const sl = config.steps[config.stepIndex].limits;
    const stepMinutes = (Date.now() - stepStartedAt) / 60000;
    if (closed) return "浏览器被关闭";
    if (stopRequested) return "手动停止";
    if (step >= maxSteps) return `达到步数上限 ${maxSteps}`;
    if (minutes >= maxMinutes) return `达到时间上限 ${maxMinutes} 分钟`;
    if (sl.maxSteps !== undefined && step - stepStartStep >= sl.maxSteps) return `${stepTag()}达到步数上限 ${sl.maxSteps}`;
    if (sl.maxMinutes !== undefined && stepMinutes >= sl.maxMinutes) return `${stepTag()}达到时间上限 ${sl.maxMinutes} 分钟`;
    return null;
  };

  /** 给游戏脚本的能力（src/script/game.ts 的 Host）；page 换新号时会换，所以都现取 */
  const host: Host = {
    scale,
    frame: () => frame,
    settle: async () => (frame = await waitStable(page)),
    grab: async () => (frame = await grab(page)),
    act: async (action, label, info) => {
      const { name, hash } = await newStep();
      let failed: string | null = null;
      try {
        await act(page, action, {});
      } catch (err) {
        failed = `执行失败：${(err as Error).message}`;
      }
      const after = await waitStable(page);
      const diff = failed ? 0 : await frameDiff(frame, after);
      // 整屏没怎么变：再看点的那块（开盲盒、勾选框这类只改一小块）
      const region = (info as { region?: [number, number, number, number] }).region;
      const local = !failed && region && diff < NO_CHANGE ? await regionDiff(frame.png, after.png, region).catch(() => undefined) : undefined;
      const animating = !frame.stable && !after.stable && diff < BIG_CHANGE;
      const result =
        local !== undefined && local >= LOCAL_CHANGE
          ? `整屏只变化 ${pctText(diff)}，但点的那块变化 ${pctText(local)}：点中了，只改了这一块`
          : `${resultText({ blocked: failed, macro: null, action, diff, animating })}${local !== undefined ? `（点的那块变化 ${pctText(local)}）` : ""}`;
      const shown = scaleAction(action, scale);
      const rec: StepRecord = {
        step,
        auto: "script",
        screen: (info as { rule?: string }).rule ?? "（脚本）",
        screenType: "unknown",
        actType: action.type,
        x: "x" in shown ? shown.x : null,
        y: "y" in shown ? shown.y : null,
        action: `${describeAction(shown)} ${label}`,
        target: label,
        expect: "",
        result,
        bigChange: diff >= BIG_CHANGE,
        expectMet: "unknown",
        events: takeEvents(),
        note: "游戏脚本",
      };
      console.log(`#${name} [script] ${label} | ${describeAction(action)} | ${result} | Lv${signals.level ?? "?"}`);
      await writeStep(step, { step, auto: "script", hash, script: { label, ...info }, action, diff, ...(local !== undefined ? { local } : {}), result, record: rec });
      frame = after;
      return { diff, ...(local !== undefined ? { local } : {}) };
    },
    // 脚本想交给 AI 的地方（认不出画面、点了一直没反应、规则里写了 g.ai()）：运行器不问模型，记下这一帧停下
    ai: async (why, info) => {
      frame = await waitStable(page);
      const { name, hash } = await newStep();
      const rec: StepRecord = {
        step,
        auto: "script",
        screen: "（脚本接不住）",
        screenType: "unknown",
        actType: "wait",
        x: null,
        y: null,
        action: "停下",
        target: "",
        expect: "",
        result: why,
        bigChange: false,
        expectMet: "unknown",
        events: takeEvents(),
        note: "游戏脚本接不住，运行器不调用模型",
      };
      stepMissFrames.push({ frame: step, why });
      console.log(`#${name} [script] ${why} | 脚本接不住，停下`);
      await writeStep(step, { step, auto: "script", miss: true, hash, why, ...(info?.state ? { scriptState: info.state } : {}), result: why, record: rec });
      fail(`脚本接不住：${why}`);
    },
    stop: () => stopReason || (judgeStep() !== null ? "成功条件有了结果" : null) || limitReason(),
    level: () => signals.level,
    wait: (ms) => page.waitForTimeout(ms).catch(() => {}),
    log: (text) => console.log(`    【脚本】${text}`),
    templates,
    guides,
  };

  /** 跑这一步的游戏脚本；结束（走完、停下、出错）后记下原因 */
  const runScript = async (fn: ScriptFn): Promise<void> => {
    const i = config.stepIndex;
    scriptEnd.set(i, "还在跑");
    console.log(`    【脚本】开始${multi ? stepTag() : ""}`);
    const g = new Game(host);
    try {
      await fn(g);
      scriptEnd.set(i, "走完了，成功条件还没满足");
    } catch (err) {
      if (err instanceof ScriptStop) scriptEnd.set(i, `停下：${err.reason}`);
      else {
        scriptEnd.set(i, `出错：${(err as Error).message}`);
        console.log((err as Error).stack);
      }
    }
    console.log(`    【脚本】${scriptEnd.get(i)}`);
    if (g.ruleHits.size) {
      scriptRules.set(i, Object.fromEntries(g.ruleHits));
      console.log(`    【脚本】规则用了几次：${formatRuleHits(g.ruleHits)}`);
    }
  };

  try {
    while (!stopReason) {
      const outcome = judgeStep();
      if (outcome?.ok && config.stepIndex + 1 < config.steps.length) {
        finishStep(true, outcome.reason);
        await enterStep(config.stepIndex + 1);
        continue;
      }
      if (outcome) {
        finishStep(outcome.ok, outcome.reason);
        ok = outcome.ok;
        stopReason = !multi ? outcome.reason : outcome.ok ? `成功：${config.steps.length} 步全部完成` : `${stepTag()}${outcome.reason}`;
        break;
      }
      const limit = limitReason();
      if (limit) {
        finishStep(false, limit);
        stopReason = limit;
        break;
      }

      // 不操作的步骤：只等上报
      if (!config.act) {
        await page.waitForTimeout(POLL_MS).catch(() => {});
        continue;
      }

      // 页面守卫：离开游戏地址就拉回来
      if (!onGame()) {
        console.log(`    【守卫】页面离开了游戏（${page.url()}），返回`);
        await page.goto(config.url, { waitUntil: "domcontentloaded" });
        continue;
      }

      const fn = scripts.get(config.steps[config.stepIndex].id);
      if (!fn) {
        fail(`script.ts 里没有${multi ? "这一步" : "这个目标"}的脚本`);
        break;
      }
      if (!scriptEnd.has(config.stepIndex)) {
        await runScript(fn);
        continue;
      }
      // 脚本已经结束、成功条件还没结果：上报可能晚到，等一会儿；还没有就算没成功
      const waitUntil = Date.now() + END_GRACE_MS;
      while (Date.now() < waitUntil && judgeStep() === null && !limitReason()) await page.waitForTimeout(POLL_MS).catch(() => {});
      if (judgeStep() === null && !limitReason()) fail(`脚本${scriptEnd.get(config.stepIndex)}`);
    }
  } catch (err) {
    // 浏览器中途没了之类：照常写总结
    const reason = closed ? "浏览器被关闭" : `运行器出错：${(err as Error).message.split("\n")[0]}`;
    if (!closed) console.log((err as Error).stack);
    if (!stopReason) fail(reason);
  }

  const minutes = (Date.now() - startedAt) / 60000;
  const missFrames = stepResults.reduce((n: number, s) => n + (s as { missFrames: unknown[] }).missFrames.length, 0);
  const scriptSteps = step - missFrames;
  const summary = {
    appId: config.appId,
    goalId: config.goalId,
    purpose,
    /** 运行器跑的局：没有模型 */
    runner: true,
    backend: "不调用模型（运行器）",
    model: null,
    /** 截图像素尺寸 */
    shot: { width: config.browser.viewport.width * scale, height: config.browser.viewport.height * scale },
    startedAt: new Date(startedAt).toISOString(),
    minutes: Math.round(minutes * 10) / 10,
    steps: step,
    llmCalls: 0,
    autoSteps: scriptSteps,
    scriptSteps,
    costUsd: 0,
    level: signals.level,
    ok,
    stopReason,
    /** 游戏脚本：每一步怎么结束的、规则表每条规则用了几次（第几步从 0 起） */
    script: { steps: [...scriptEnd].map(([i, end]) => ({ goalStep: config.steps[i].id, end, rules: scriptRules.get(i) ?? null })) },
    guides: guides ? { clicks: guides.clicks, off: [...guides.off] } : null,
    /** 每一步的结果（没写 steps 的目标只有一步） */
    goalSteps: stepResults,
    reports: signals.reports,
  };
  await writeFile(join(outDir, "run.json"), JSON.stringify(summary, null, 2));
  const report = await writeReport(outDir).catch((err) => {
    console.log(`生成 HTML 回放失败：${(err as Error).message}`);
    return null;
  });
  console.log(`\n结束：${stopReason}。游戏脚本 ${scriptSteps} 步，没有调用模型，${summary.minutes} 分钟，等级 ${signals.level ?? "?"}`);
  console.log(`产物：${outDir}`);
  if (report) console.log(`回放：${report}`);

  process.off("SIGINT", onSigint);
  if (!opts.keep && !closed) await game.close().catch(() => {});
  return { ok, stopReason, outDir };
}

/** 命令行参数；main.ts 把有脚本的目标转交过来时也用它（--max-cost、--no-script 收下不用：运行器不花钱、只跑脚本） */
export const RUNNER_ARGS = {
  "max-steps": { type: "string" },
  "max-minutes": { type: "string" },
  "max-cost": { type: "string" },
  profile: { type: "string" },
  keep: { type: "boolean", default: false },
  "no-guides": { type: "boolean", default: false },
  purpose: { type: "string", default: "online" },
  out: { type: "string" },
  "run-dir": { type: "string" },
  slot: { type: "string" },
} as const;

async function cli() {
  try {
    process.loadEnvFile(join(ROOT_DIR, ".env")); // stg 的 Basic 认证
  } catch {}
  const { values, positionals } = parseArgs({ allowPositionals: true, options: RUNNER_ARGS });
  const [appId, goalId] = positionals;
  if (!appId || !goalId) {
    console.error(
      "用法：npx tsx src/runner.ts <appId> <goalId> [--max-steps N] [--max-minutes N] [--profile dir] [--keep] [--no-guides] [--purpose 用途] [--out 目录 | --run-dir 目录] [--slot n]",
    );
    process.exit(1);
  }
  await runScripted({
    appId,
    goalId,
    maxSteps: values["max-steps"] ? Number(values["max-steps"]) : undefined,
    maxMinutes: values["max-minutes"] ? Number(values["max-minutes"]) : undefined,
    profile: values.profile,
    keep: values.keep,
    noGuides: values["no-guides"],
    purpose: values.purpose,
    out: values.out,
    runDir: values["run-dir"],
    slot: values.slot !== undefined ? Number(values.slot) : undefined,
  });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
