/**
 * 自动玩。截图 → Claude → 守卫 → 执行，循环直到达成目标 / 超步数 / 超预算 / 超时 / 卡死。
 *
 * 用法：
 *   npx tsx src/main.ts <appId> <goalId> [--max-steps 15] [--max-cost 1] [--profile dir] [--keep] [--no-script] [--no-guides]
 *
 *   配置在 games/<appId>.yaml，goalId 是其中 goals 下的一个 key
 *
 *   --max-steps / --max-cost  覆盖配置里的上限（测试时用小一点）
 *   --profile                 用持久化 profile 继续同一个账号；不加则每次都是新账号
 *   --keep                    结束后不关浏览器
 *   --no-script               不用自动脚本（autoscripts/<appId>/<goalId>/script.ts），全程问 AI，用来对比
 *                             （有 script.ts 的目标默认只按脚本跑、不调用 AI；只有 --purpose practice 的训练局认不出画面时问 AI）
 *   --no-guides               不认引导标识（autoscripts/<appId>/guides/），用来对比
 *   --purpose <用途>          online（默认，正式运行）、practice（练习）、explore（探索：不用脚本和引导标识，每步都问 AI）；
 *                             以前还有 selftest（自测）、verify（验证）、regress（线上回归）。只影响用不用脚本和 run.json 里记的用途
 *   --out <目录>              这一局的目录建在这个目录下
 *   --run-dir <目录>          这一局的目录就用它（训练、验证传入，并行跑时才认得出哪个目录是哪一局）
 *   --slot <n>                并行跑局时的第几个窗口（从 0 起）：浏览器窗口按它并排摆开，不互相挡住
 *
 * 有自动脚本（script.ts，见 src/script/game.ts）的步骤按脚本走：脚本认不出的画面交给 AI 做一步再回到脚本，
 * 脚本结束了成功条件还没满足，剩下的交给 AI。没有脚本的步骤每一帧都问 AI（画面上认出引导标识就直接点）。探索局不用脚本。
 *
 * 按 Ctrl+C 会在当前这一步做完后停下，并照常写总结。
 * 产物在 runs/<appId>/<goalId>/sessions/<时间>-run/（不加 --out 时），play 的局在 play/<时间>/ 下，路径见 paths.ts：
 * NNNN.png（送给模型的图）、NNNN.mark.png（标注）、NNNN.json、run.json、memory.json、report.html（HTML 回放，见 report.ts）
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decide, makeBackend, toAction, type Decision, type Situation } from "./brain.js";
import { act, describeAction, openGame, scaleAction, type Action } from "./browser.js";
import { loadConfig, stepConfig } from "./config.js";
import { DEFAULT_MOVING, drawBoxes, drawDecision, findMoving, frameDiff, grab, regionDiff, waitStable, type Frame } from "./frames.js";
import { checkAction, type Verdict } from "./guard.js";
import { Guides } from "./guide.js";
import { dhash } from "./hash.js";
import type { RepeatResult } from "./macro.js";
import { BIG_CHANGE, NO_CHANGE, POLL_MS, pctText, resultText, timestamp } from "./run-util.js";
import { runScripted, usesRunner } from "./runner.js";
import { RunMemory, type StepRecord } from "./memory/run.js";
import { writeReport } from "./report.js";
import { TrackingRecorder } from "./tracking/recorder.js";
import { writeTrackingReport } from "./tracking/report.js";
import { capturePaths, describeSuccess, explain, judge } from "./success.js";
import type { Step } from "./schema.js";
import { nextAccount, watchSignals, type Report } from "./signals.js";
import { StuckDetector, type StuckSign } from "./stuck.js";
import { autoScriptDir, goalScriptDir, ROOT_DIR, runsDir } from "./paths.js";
import { Game, LOCAL_CHANGE, ScriptStop, type Host, type ScriptFn } from "./script/game.js";
import { loadScript } from "./script/load.js";
import { formatRuleHits } from "./script/rules.js";
import { Templates, templatesDir } from "./script/templates.js";

try {
  process.loadEnvFile(join(ROOT_DIR, ".env"));
} catch {}

/** 最近几步带给模型 */
const RECENT_STEPS = 10;
/** 2 级回主界面：AI 试了这么多步还没进展，系统点一次关闭 / Escape */
const HOME_TRIES = 3;

/** 终端颜色：输出到终端才加（训练、play 的子进程继承终端也算）；重定向到文件、设了 NO_COLOR 就不加，FORCE_COLOR 强制加 */
const COLOR = !process.env.NO_COLOR && (!!process.env.FORCE_COLOR || !!process.stdout.isTTY);
const AI_LINE = "1;36"; // 调用 AI 的帧：粗体青色
const AI_REASON = "36"; // AI 给的理由：青色
const AI_FAIL = "1;31"; // AI 调用失败：粗体红色
const paint = (code: string, s: string) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-steps": { type: "string" },
      "max-cost": { type: "string" },
      profile: { type: "string" },
      keep: { type: "boolean", default: false },
      "no-guides": { type: "boolean", default: false },
      "no-script": { type: "boolean", default: false },
      purpose: { type: "string", default: "online" },
      out: { type: "string" },
      "run-dir": { type: "string" },
      slot: { type: "string" },
      "max-minutes": { type: "string" },
    },
  });
  const [appId, goalId] = positionals;
  if (!appId || !goalId) {
    console.error(
      "用法：npx tsx src/main.ts <appId> <goalId> [--max-steps N] [--max-cost USD] [--profile dir] [--keep] [--no-script] [--no-guides] [--purpose online|practice|explore|selftest|verify|regress] [--out 目录 | --run-dir 目录] [--slot n]",
    );
    process.exit(1);
  }
  // 有 script.ts 的目标交给运行器（runner.ts）：只按脚本跑，不调用 AI。训练局、探索局、--no-script 除外
  if (usesRunner(appId, goalId, values.purpose as string, values["no-script"])) {
    await runScripted({
      appId,
      goalId,
      maxSteps: values["max-steps"] ? Number(values["max-steps"]) : undefined,
      maxMinutes: values["max-minutes"] ? Number(values["max-minutes"]) : undefined,
      profile: values.profile,
      keep: values.keep,
      noGuides: values["no-guides"],
      purpose: values.purpose as string,
      out: values.out,
      runDir: values["run-dir"],
      slot: values.slot !== undefined ? Number(values.slot) : undefined,
    });
    process.exit(0);
  }
  /** 当前这一步的配置（分步目标换步时换成下一步的，见 enterStep） */
  let config = await loadConfig(appId, goalId);
  if (values["max-steps"]) config.limits.maxSteps = Number(values["max-steps"]);
  if (values["max-cost"]) config.limits.maxCostUsd = Number(values["max-cost"]);
  if (values["max-minutes"]) config.limits.maxMinutes = Number(values["max-minutes"]);
  const { maxSteps, maxCostUsd, maxMinutes } = config.limits;
  const scale = config.browser.scale;

  const backend = makeBackend(config);
  const purpose = values.purpose as string;
  if (!["online", "practice", "explore", "selftest", "verify", "regress"].includes(purpose)) {
    console.error(`--purpose 只能是 online、practice、explore、selftest、verify、regress：${purpose}`);
    process.exit(1);
  }
  const parentDir = values.out ? resolve(values.out) : runsDir(config.appId, config.goalId, "sessions");
  const outDir = values["run-dir"] ? resolve(values["run-dir"]) : join(parentDir, `${timestamp()}-run`);
  const slot = values.slot !== undefined ? Number(values.slot) : undefined;
  await mkdir(outDir, { recursive: true });
  const startedAt = Date.now();

  /** 引导标识（手指等）：探索时不用（让 AI 自己玩） */
  const guides = !values["no-guides"] && purpose !== "explore" ? await Guides.load(join(autoScriptDir(config.appId), "guides")) : null;
  /** 自动脚本：每个 step 一个函数；探索时不用 */
  const scripts =
    !values["no-script"] && purpose !== "explore" ? await loadScript(goalScriptDir(config.appId, config.goalId), config.goalId) : null;
  /**
   * 有 script.ts 的目标只按脚本跑，不调用 AI：认不出画面、脚本走完了还没成功，都直接停下。
   * 只有训练局（practice）让 AI 接一步：train 靠这些帧找脚本的漏洞，而且要接着往后跑才看得到后面的洞。
   */
  const scriptAi = purpose === "practice";
  const templates = scripts ? await Templates.load(templatesDir(autoScriptDir(config.appId))) : null;
  const memory = new RunMemory(config.success.levelGte ?? null);
  const stuck = new StuckDetector(scale);

  const multi = config.steps.length > 1;
  const stepLine = (s: (typeof config.steps)[number]) => `${describeSuccess(s.success)}${s.act ? "" : "（不调用 AI，只等上报）"}`;
  console.log(
    `游戏 ${config.appId}，目标 ${config.goalId}（${config.goalName}）：${multi ? `${config.steps.length} 步` : stepLine(config.steps[0])}。上限：${maxSteps} 步 / $${maxCostUsd} / ${maxMinutes} 分钟。后端：${backend.name}`,
  );
  if (multi) {
    const startText = { none: "", reload: "先刷新页面；", "new-account": "先换新号；" };
    config.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s.id}（${s.name}）：${startText[s.start]}${stepLine(s)}`));
  }
  if (guides) console.log(`引导标识：${guides.names}，没有脚本的步骤画面上认出来就点，不问 AI`);
  console.log(
    scripts
      ? `自动脚本：${[...scripts.keys()].join("、")}（${templates!.names.length} 个画面模板），${scriptAi ? "按脚本走，认不出的画面问 AI（训练局）" : "只按脚本走，不调用 AI"}`
      : purpose === "explore" || values["no-script"]
        ? "自动脚本：不用，每步都问 AI"
        : "自动脚本：这个目标还没有，每步都问 AI",
  );
  console.log(`产物：${outDir}\n`);

  /** 打点校验的目标：录下完整的上报、规则，局结束时出打点校验报告 */
  const tracker = config.tracking ? new TrackingRecorder(outDir, { appId: config.appId, goalId: config.goalId, url: config.url, stage: config.tracking, steps: config.steps }) : null;
  const attachTracker: Parameters<typeof openGame>[3] = tracker ? (c, p) => tracker.attach(c, p) : undefined;
  let game = await openGame(config, values.profile, slot, attachTracker);
  let { page, context } = game;
  let reportProgress = false;
  const capture = capturePaths(config.steps.map((s) => s.success));
  const onReport = (r: Report) => {
    const vals = Object.entries(r.values ?? {}).map(([k, v]) => `${k}=${v}`);
    console.log(`    【上报】${r.type}${r.level !== null ? `：等级 ${r.level}` : ""}${vals.length ? `（${vals.join("，")}）` : ""}`);
    if (memory.observeReport(r)) reportProgress = true;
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
  /** 这一步的成功条件满足了几项（多满足一项算"有进展"） */
  const successMet = () =>
    explain(
      config.success,
      signals.reports.filter((r) => r.account === signals.account),
      signals.reports.slice(stepReportStart),
    ).filter((x) => x.ok).length;
  /** 这一步到目前为止成功条件最多满足过几项 */
  let stepBestMet = successMet();
  /** 上一次问 AI 之后，进入过这一步没见过的画面 */
  let frameProgress = false;
  /** 成功条件已经有结果（成功或失败） */
  const decided = () => judgeStep() !== null;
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
  process.on("SIGINT", () => {
    if (stopRequested) process.exit(1);
    stopRequested = true;
    console.log("\n收到 Ctrl+C，这一步做完后停止（再按一次立即退出）");
  });
  /** 换新号时系统自己关浏览器，不算「浏览器被关闭」 */
  let switching = false;
  const watchClose = () => {
    const ctx = context;
    ctx.on("close", () => {
      if (ctx === context && !switching) closed = true;
    });
  };
  watchClose();

  let notes: string[] = [];
  let cost = 0;
  let llmCalls = 0;
  let autoSteps = 0;
  /** 按游戏脚本执行的步（算在 autoSteps 里） */
  let scriptSteps = 0;
  /** 每一步的游戏脚本跑过了没有、怎么结束的（第几步 → 结束原因） */
  const scriptEnd = new Map<number, string>();
  /** 规则表脚本：每一步里每条规则用了几次 */
  const scriptRules = new Map<number, Record<string, number>>();
  let step = 0;
  let stopReason = "";
  let frame = await waitStable(page);
  const nameOf = (n: number) => String(n).padStart(4, "0");

  const writeStep = (n: number, data: object) =>
    writeFile(join(outDir, `${nameOf(n)}.json`), JSON.stringify({ goalStep: config.steps[config.stepIndex].id, ...data }, null, 2));

  // ── 分步目标：每一步的起点和结果 ──
  let stepStartedAt = startedAt;
  let stepStartStep = 0;
  let stepStartCost = 0;
  let stepStartLlm = 0;
  let stepStartScript = 0;
  /** 这一步里调用了 AI 的帧（验证报告用：有脚本的步骤调用了 AI，说明游戏可能更新了） */
  let stepAiFrames: { frame: number; screen: string; why: string }[] = [];
  let stepMissFrames: { frame: number; why: string }[] = [];
  const stepResults: {
    id: string;
    name: string;
    ok: boolean;
    /** 可选的步没做成，跳过了（ok 为 false，但不算这一局失败） */
    skipped?: boolean;
    reason: string;
    steps: number;
    minutes: number;
    costUsd: number;
    llmCalls: number;
    scriptSteps: number;
    /** 这一步有没有游戏脚本 */
    hasScript: boolean;
    aiFrames: { frame: number; screen: string }[];
    /** 脚本接不住、又不调用 AI 而停下的帧 */
    missFrames: { frame: number; why: string }[];
    /** 这一步期间收到的平台上报（类型，按时间顺序） */
    events: string[];
  }[] = [];
  const stepTag = () => `第 ${config.stepIndex + 1}/${config.steps.length} 步「${config.steps[config.stepIndex].name}」`;
  const finishStep = (ok: boolean, reason: string, skipped = false) => {
    stepResults.push({
      id: config.steps[config.stepIndex].id,
      name: config.steps[config.stepIndex].name,
      ok,
      ...(skipped ? { skipped } : {}),
      reason,
      steps: step - stepStartStep,
      minutes: Math.round(((Date.now() - stepStartedAt) / 60000) * 10) / 10,
      costUsd: Math.round((cost - stepStartCost) * 10000) / 10000,
      llmCalls: llmCalls - stepStartLlm,
      scriptSteps: scriptSteps - stepStartScript,
      hasScript: !!scripts?.has(config.steps[config.stepIndex].id),
      aiFrames: stepAiFrames,
      missFrames: stepMissFrames,
      events: signals.reports.slice(stepReportStart).map((r) => r.type),
    });
    if (multi) console.log(`    【步骤】${stepTag()} ${reason}`);
  };

  /** 进入第 i 步：换配置，按 start 刷新页面或换新号 */
  const enterStep = async (i: number) => {
    const prev = config.steps[config.stepIndex];
    config = stepConfig(config, i);
    const st = config.steps[i];
    memory.targetLevel = config.success.levelGte ?? null;
    stepReportStart = signals.reports.length;
    // 在刷新、换号之前：之后的上报都算这一步的
    if (st.start === "new-account") tracker?.newAccount();
    tracker?.enterStep(i);
    let how = "";
    if (st.start === "reload") {
      how = "系统刚刚刷新了页面（同一账号重新登录）。";
      console.log("    【步骤】刷新页面");
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    } else if (st.start === "new-account") {
      how = "系统刚刚换了一个全新的账号重新打开游戏，之前的进度都不在这个账号上。";
      console.log("    【步骤】换新号：关掉浏览器，用全新的浏览器重新打开游戏");
      switching = true;
      await game.close().catch(() => {});
      nextAccount(signals);
      memory.newAccount();
      stepReportStart = signals.reports.length;
      game = await openGame(config, undefined, slot, attachTracker); // 不用 --profile：全新的浏览器就是新账号
      ({ page, context } = game);
      watchSignals(context, onReport, capture, signals);
      guardPopups();
      watchClose();
      switching = false;
    }
    stepStartedAt = Date.now();
    stepStartStep = step;
    stepStartCost = cost;
    stepStartLlm = llmCalls;
    stepStartScript = scriptSteps;
    stepAiFrames = [];
    stepMissFrames = [];
    memory.newGoalStep();
    stepBestMet = successMet();
    frameProgress = false;
    stuck.progress(step);
    notes.push(`第 ${config.stepIndex} 步「${prev.name}」已完成。${how}现在开始第 ${i + 1} 步「${st.name}」。`);
    console.log(`    【步骤】开始${stepTag()}：${stepLine(st)}`);
    frame = await waitStable(page);
  };

  /** 下一次问 AI 时用这张图代替 frame.png（观察时画了框的截图），用一次就清掉 */
  let aiImage: Buffer | null = null;
  /** 2、3 级自救期间每次问 AI 都带上的提示（有进展降回 0 级后不再带） */
  let standing: (() => string) | null = null;
  /** 2 级回主界面：AI 试了几步还没进展，系统点过一次关闭 / Escape 了 */
  let homeKicked = false;

  /** 系统动作脱困：点关闭按钮（没有就按 Escape）或刷新页面；作为一个系统步记录。返回动作后的画面 */
  const rescue = async (kind: "close" | "reload", lvl: number, sign: StuckSign, st: Step | undefined, rec: StepRecord): Promise<Frame> => {
    step += 1;
    let what: string;
    let action: Action;
    if (kind === "close") {
      const close = st?.elements.find((e) => e.kind === "close");
      if (close) {
        action = { type: "click", x: Math.round(close.x / scale), y: Math.round(close.y / scale) };
        what = `点关闭按钮「${close.label}」(${close.x},${close.y})`;
      } else {
        action = { type: "key", key: "Escape" };
        what = "按 Escape";
      }
      await act(page, action).catch(() => {});
    } else {
      action = { type: "wait", ms: 0 };
      what = "刷新页面";
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    }
    const after = await waitStable(page);
    const diff = await frameDiff(frame, after);
    const result = `画面变化 ${pctText(diff)}`;
    console.log(`    【卡住】${sign.detail} → ${lvl} 级：系统${what}，${result}`);
    notes.push(`【卡住】${sign.detail}。系统为了脱困，刚才${what}。请重新观察画面。`);
    const r: StepRecord = {
      step,
      auto: "recover",
      screen: rec.screen,
      screenType: rec.screenType,
      actType: action.type,
      x: null,
      y: null,
      action: what,
      target: what,
      expect: "",
      result,
      bigChange: diff >= BIG_CHANGE,
      expectMet: "unknown",
      events: takeEvents(),
      note: `卡住（${sign.kind}），自救 ${lvl} 级：${what}`,
    };
    memory.add(r);
    await writeStep(step, { step, auto: "recover", level: lvl, sign, record: r });
    return after;
  };

  /**
   * 卡住自救（级别见 src/stuck.ts）。返回自救后的新画面（没有新画面时返回 null）。
   * 1 观察：停手几秒、连拍，把一直在动的小块（多半是引导）框出来交给 AI
   * 2 回主界面：AI 照提示回主界面，几步还没进展系统点一次关闭 / Escape
   * 3 探索：给 AI 要找的地方和这一步已经去过的界面，一处一处找
   * 4 刷新页面  5 停止
   */
  const recover = async (lvl: number, sign: StuckSign, st: Step | undefined, rec: StepRecord): Promise<Frame | null> => {
    const tried = sign.tried.length ? `已经试过：${sign.tried.join("；")}。` : "";
    standing = null;
    rec.note = `卡住（${sign.kind}），自救 ${lvl} 级`;
    if (lvl === 1) {
      const { frame: seen, boxes } = await findMoving(page);
      const secs = DEFAULT_MOVING.idleMs / 1000;
      if (boxes.length) {
        const marked = await drawBoxes(seen.png, seen.width, seen.height, boxes);
        await writeFile(join(outDir, `${nameOf(step)}.moving.png`), marked);
        aiImage = marked;
        const list = boxes.map((b, i) => `${i + 1} 号在 (${b.x + Math.round(b.w / 2)},${b.y + Math.round(b.h / 2)})，大小 ${b.w}×${b.h}`).join("；");
        notes.push(
          `【卡住】${sign.detail}。${tried}系统停手观察了 ${secs} 秒，画面上这几处一直在动（截图上的黄框和编号，坐标是框的中心）：${list}。` +
            "引导的手指、光圈、箭头常常就是这样一直在动的：先点最像引导的那一处；都不像引导，就换一个和之前完全不同的操作。",
        );
      } else {
        notes.push(
          `【卡住】${sign.detail}。${tried}这些操作多半不对。系统停手观察了 ${secs} 秒，画面上没有一直在动的小块（没发现引导）。` +
            "请换一个完全不同的操作：关掉弹窗、返回上一级，或者照任务栏去做。",
        );
      }
      console.log(`    【卡住】${sign.detail} → 1 级：观察 ${secs} 秒，一直在动的小块 ${boxes.length} 处${boxes.length ? `：${boxes.map((b) => `(${b.x},${b.y} ${b.w}×${b.h} ${b.activity})`).join(" ")}` : ""}`);
      return seen;
    }
    if (lvl === 2) {
      homeKicked = false;
      notes.push(`【卡住】${sign.detail}。${tried}`);
      standing = () =>
        "【回主界面】这一步卡住了，系统要你先回主界面（大厅 / 主城 / 主页）：关掉面板和弹窗，点返回或主页按钮；" +
        "回到主界面后看任务栏、红点、新解锁的入口，再接着完成这一步的目标。不要再在刚才的面板里做同样的操作。";
      console.log(`    【卡住】${sign.detail} → 2 级：让 AI 回主界面`);
      return null;
    }
    if (lvl === 3) {
      notes.push(`【卡住】${sign.detail}。${tried}`);
      standing = () => {
        const seen = memory.visitedScreens();
        return (
          "【探索】这一步卡住了，系统要你一处一处找入口：每次去一个还没去过的地方，看完回主界面再去下一个。" +
          "要看的地方：任务（任务栏、任务列表）、商店、主菜单、设置、货币旁边的「＋」，以及上面通用经验和这款游戏提示里写的入口。" +
          `这一步已经去过的界面：${seen.length ? seen.join("、") : "（还没有）"}。`
        );
      };
      console.log(`    【卡住】${sign.detail} → 3 级：让 AI 一处一处探索（这一步去过 ${memory.visitedScreens().length} 个界面）`);
      return null;
    }
    if (lvl === 4) return rescue("reload", lvl, sign, st, rec);
    stopReason = `卡住且自救无效：${sign.detail}`;
    console.log(`    【卡住】${sign.detail} → 5 级：停止`);
    return null;
  };

  /** 问 AI 做一步，对着当前画面 frame：name、hash 是这一帧（已经记了步数、存了截图）；why：为什么要问 AI */
  const aiStep = async (why: string, name: string, hash: string, scriptState?: object): Promise<void> => {
      const situation: Situation = {
        recent: memory.recentLines(RECENT_STEPS),
        stable: frame.stable,
        level: signals.level,
        state: memory.stateLines(),
        episodes: memory.episodes.slice(-4),
        notes: [...notes, ...(standing && (stuck.level === 2 || stuck.level === 3) ? [standing()] : [])],
      };
      notes = [];
      const image = aiImage ?? frame.png;
      aiImage = null;

      let decision: Decision | null = null;
      let error: string | null = null;
      try {
        decision = await decide(backend, config, image, situation);
        cost += decision.usage.costUsd;
        llmCalls += decision.attempts;
      } catch (err) {
        error = (err as Error).message;
        llmCalls += 2;
      }
      const st = decision?.step;

      // ── 记账：上一步的预期、子目标 ──
      const screen = st ? st.screen.name : "（AI 调用失败）";
      if (st) {
        memory.setPrevExpect(st.prevExpectMet);
        for (const m of st.memoryWrites) if (m.scope === "subgoal") memory.addSubgoal(m.key, m.text);
      }
      // ── 进展：只认和目标有关的变化，不看 AI 起的界面名和自评（AI 会给同一个面板起不同的名字、自评达成，骗过卡住检测） ──
      // 本局新的上报类型或等级提升；这一步成功条件多满足了一项；进入了这一步没见过的画面
      const metNow = successMet();
      const progress = reportProgress || frameProgress || metNow > stepBestMet;
      stepBestMet = Math.max(stepBestMet, metNow);
      reportProgress = false;
      frameProgress = false;
      if (progress) stuck.progress(step);

      // ── 动作：换算、守卫、执行 ──
      let action: Action | null = null;
      let verdict: Verdict = { ok: true };
      if (!st) {
        action = { type: "wait", ms: 2000 };
        notes.push("上一步 AI 调用失败，系统等待了 2 秒。");
      } else {
        action = toAction(st, config);
        verdict = action ? checkAction(action, config) : { ok: false, reason: "动作缺少坐标" };
        if (st.action.type === "skip") {
          if (config.optional) pendingSkip = `AI 确认找不到：${st.action.reason}`;
          else notes.push("这一步不能跳过（目标里没有写可以跳过），请继续完成。");
        }
        const marked = await drawDecision(frame.png, frame.width, frame.height, st.elements, st.action);
        await writeFile(join(outDir, `${name}.mark.png`), marked);
        if (!verdict.ok) {
          notes.push(`上一步想 ${st.action.type}「${st.action.target}」，被系统拦截：${verdict.reason}。请换一个操作。`);
        }
      }

      let macro: RepeatResult | null = null;
      if (action && verdict.ok) {
        try {
          macro = await act(page, action, {
            shouldStop: () => closed || stopRequested || decided(),
          });
        } catch (err) {
          verdict = { ok: false, reason: `执行失败：${(err as Error).message}` };
        }
      }
      const after = await waitStable(page);
      const diff = verdict.ok ? await frameDiff(frame, after) : 0;
      // 前后两帧都没稳定时，小幅变化多半只是动画（战斗、引导波纹），不能说明动作起了作用
      const animating = !frame.stable && !after.stable && diff < BIG_CHANGE;
      const result = resultText({ blocked: verdict.ok ? null : verdict.reason, macro, action, diff, animating });

      // 记忆里的动作用截图坐标描述，和 AI 看到的坐标一致
      const shown = action ? describeAction(scaleAction(action, scale)) : describeAction(null);
      const rec: StepRecord = {
        step,
        screen,
        screenType: st?.screen.type ?? "error",
        actType: !st ? "wait" : verdict.ok ? (action?.type ?? "wait") : "blocked",
        x: st?.action.x ?? null,
        y: st?.action.y ?? null,
        action: st ? `${shown} ${st.action.target}` : `${shown}（AI 调用失败）`,
        target: st?.action.target ?? "",
        expect: st?.action.expect ?? "",
        result,
        bigChange: diff >= BIG_CHANGE || macro?.stopReason === "big_change",
        expectMet: "unknown",
        events: takeEvents(),
        note: verdict.ok ? undefined : `被拦截：${verdict.reason}`,
      };
      memory.add(rec);
      if (st) memory.noteScreen(hash, screen);
      stepAiFrames.push({ frame: step, screen, why });

      const secs = decision ? (decision.ms / 1000).toFixed(1) : "-";
      const met = st ? { yes: "✓", no: "✗", unknown: "?" }[st.prevExpectMet] : "";
      // 调用了 AI 的行在终端里高亮（失败标红），一眼分出哪些步花了钱
      console.log(
        paint(
          st ? AI_LINE : AI_FAIL,
          `#${name} [${st?.screen.type ?? "error"}] ${screen}` +
            ` | 上步预期${met} | ${describeAction(action)} ${st?.action.target ?? error ?? ""} | ${result} | Lv${signals.level ?? "?"} | ${secs}s | 累计 $${cost.toFixed(3)}`,
        ),
      );
      if (st?.action.reason) console.log(paint(AI_REASON, `        理由：${st.action.reason}`));

      // ── 卡住检测与自救 ──
      let recovered: Frame | null = null;
      const sign = stuck.check(memory.records);
      if (sign && stuck.inBattle(memory.records)) {
        // 战斗中游戏自己在推进，先不自救（src/stuck.ts 的 BATTLE_GRACE）
        stuck.hold(step);
        console.log(`    【卡住】${sign.detail} → 正在战斗，先不自救`);
      } else if (sign) recovered = await recover(stuck.escalate(step), sign, st, rec);
      else if (stuck.level === 2 && !homeKicked && stuck.idle(memory.records) >= HOME_TRIES) {
        // 回主界面：AI 几步都回不去，系统点一次关闭 / Escape
        homeKicked = true;
        recovered = await rescue("close", 2, { kind: "noprogress", detail: `回主界面 ${HOME_TRIES} 步了还没有进展`, tried: [] }, st, rec);
      }

      await writeStep(step, {
        step,
        level: signals.level,
        frame: { stable: frame.stable, ms: frame.ms },
        hash,
        why,
        // 脚本交给 AI 时它自己的状态（train 的用例复查这一帧时还原用）
        ...(scriptState ? { scriptState } : {}),
        situation,
        decision,
        error,
        action,
        verdict,
        diff,
        result,
        record: rec,
        stuck: sign ? { ...sign, level: stuck.level } : null,
      });
      frame = recovered ?? after;
  };

  /** 记一个新的步：步数加一、存截图、算指纹 */
  const newStep = async (): Promise<{ name: string; hash: string }> => {
    step += 1;
    const name = nameOf(step);
    await writeFile(join(outDir, `${name}.png`), frame.png);
    const hash = await dhash(frame.png);
    if (memory.seeFrame(hash)) frameProgress = true;
    return { name, hash };
  };

  /** 整局该停下的原因（成功条件以外的：浏览器关了、手动停止、整局的上限）；没有返回 null */
  const runLimitReason = (): string | null => {
    const minutes = (Date.now() - startedAt) / 60000;
    if (closed) return "浏览器被关闭";
    if (stopRequested) return "手动停止";
    if (step >= maxSteps) return `达到步数上限 ${maxSteps}`;
    if (cost >= maxCostUsd) return `达到花费上限 $${maxCostUsd}`;
    if (minutes >= maxMinutes) return `达到时间上限 ${maxMinutes} 分钟`;
    return null;
  };
  /** 这一步到了自己的上限；没有返回 null */
  const stepLimitReason = (): string | null => {
    const sl = config.steps[config.stepIndex].limits;
    const stepMinutes = (Date.now() - stepStartedAt) / 60000;
    if (sl.maxSteps !== undefined && step - stepStartStep >= sl.maxSteps) return `${stepTag()}达到步数上限 ${sl.maxSteps}`;
    if (sl.maxCostUsd !== undefined && cost - stepStartCost >= sl.maxCostUsd) return `${stepTag()}达到花费上限 $${sl.maxCostUsd}`;
    if (sl.maxMinutes !== undefined && stepMinutes >= sl.maxMinutes) return `${stepTag()}达到时间上限 ${sl.maxMinutes} 分钟`;
    return null;
  };

  /** 给游戏脚本的能力（src/script/game.ts 的 Host）；page 换新号时会换，所以都现取 */
  const host: Host | null = scripts
    ? {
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
          scriptSteps += 1;
          autoSteps += 1;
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
          memory.add(rec);
          stuck.progress(step);
          console.log(`#${name} [script] ${label} | ${describeAction(action)} | ${result} | Lv${signals.level ?? "?"} | 不调用 AI`);
          await writeStep(step, { step, auto: "script", hash, script: { label, ...info }, action, diff, ...(local !== undefined ? { local } : {}), result, record: rec });
          frame = after;
          return { diff, ...(local !== undefined ? { local } : {}) };
        },
        ai: async (why, info) => {
          frame = await waitStable(page);
          const { name, hash } = await newStep();
          if (scriptAi) return aiStep(why, name, hash, info?.state);
          // 不调用 AI：记下这一帧（train 以后照它补规则），停下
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
            note: "游戏脚本接不住，这个目标不调用 AI",
          };
          memory.add(rec);
          stepMissFrames.push({ frame: step, why });
          console.log(`#${name} [script] ${why} | 这个目标有脚本，不调用 AI，停下`);
          await writeStep(step, { step, auto: "script", miss: true, hash, why, ...(info?.state ? { scriptState: info.state } : {}), result: why, record: rec });
          stopReason = `脚本接不住：${why}`;
          finishStep(false, stopReason);
        },
        stop: () => stopReason || (decided() ? "成功条件有了结果" : null) || (runLimitReason() ?? stepLimitReason()),
        level: () => signals.level,
        wait: (ms) => page.waitForTimeout(ms).catch(() => {}),
        log: (text) => console.log(`    【脚本】${text}`),
        templates: templates!,
        guides,
      }
    : null;

  /** 跑这一步的游戏脚本；结束（走完、停下、出错）后记下原因；训练局剩下的交给主循环（AI），其他局就此停下 */
  const runScript = async (fn: ScriptFn): Promise<void> => {
    const i = config.stepIndex;
    scriptEnd.set(i, "还在跑");
    console.log(`    【脚本】开始${multi ? stepTag() : ""}：按游戏脚本走，${scriptAi ? "认不出的画面才问 AI" : "不调用 AI"}`);
    const g = new Game(host!);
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
    frame = await waitStable(page);
  };

  /** AI 说这一步要的功能找不到（动作 skip）：原因。下一轮循环处理 */
  let pendingSkip: string | null = null;
  /** 分步目标走完最后一步时的结论 */
  const allDone = () => {
    const skipped = stepResults.filter((r) => r.skipped).map((r) => r.name);
    return skipped.length
      ? `成功：${config.steps.length - skipped.length} 步完成，跳过 ${skipped.length} 步（${skipped.join("、")}）`
      : `成功：${config.steps.length} 步全部完成`;
  };

  for (;;) {
    if (!stopReason) {
      const outcome = judgeStep();
      if (outcome?.ok && config.stepIndex + 1 < config.steps.length) {
        finishStep(true, outcome.reason);
        await enterStep(config.stepIndex + 1);
        continue;
      }
      if (outcome) {
        finishStep(outcome.ok, outcome.reason);
        stopReason = !multi ? outcome.reason : outcome.ok ? allDone() : `${stepTag()}${outcome.reason}`;
      } else {
        const runLimit = runLimitReason();
        // 可选的步：AI 说找不到，或到了这一步自己的上限，记为跳过，接着做下一步
        const skip = runLimit ? null : (pendingSkip ?? (config.optional ? stepLimitReason() : null));
        pendingSkip = null;
        if (skip) {
          finishStep(false, `跳过：${skip}`, true);
          tracker?.skipStep(skip);
          if (config.stepIndex + 1 < config.steps.length) {
            await enterStep(config.stepIndex + 1);
            continue;
          }
          stopReason = allDone();
        } else {
          stopReason = runLimit ?? stepLimitReason() ?? "";
          if (stopReason) finishStep(false, stopReason);
        }
      }
    }
    if (stopReason) break;

    // 不调用 AI 的目标：只等上报
    if (!config.act) {
      await page.waitForTimeout(POLL_MS).catch(() => {});
      continue;
    }

    // 页面守卫：离开游戏地址就拉回来
    if (!onGame()) {
      console.log(`    【守卫】页面离开了游戏（${page.url()}），返回`);
      await page.goto(config.url, { waitUntil: "domcontentloaded" });
      notes.push("页面刚才离开了游戏，系统已经自动返回游戏页面。");
      frame = await waitStable(page);
      continue;
    }

    // ── 游戏脚本：这一步有脚本就先按脚本走（每一步只跑一次），脚本结束后剩下的交给 AI ──
    const scriptFn = scripts?.get(config.steps[config.stepIndex].id);
    if (scriptFn && !scriptEnd.has(config.stepIndex)) {
      await runScript(scriptFn);
      continue;
    }
    // 有 script.ts 的目标不调用 AI：脚本结束了还没成功、或者这一步没写脚本，就停下
    if (scripts && !scriptAi) {
      stopReason = scriptFn ? `脚本${scriptEnd.get(config.stepIndex)}` : `script.ts 里没有${multi ? stepTag() : "这个目标"}的脚本`;
      finishStep(false, stopReason);
      break;
    }

    const { name, hash } = await newStep();

    // ── 引导标识：画面上有认识的引导图标（手指等）就点它，不问 AI ──
    const guideHit = guides?.active ? await guides.find(frame.png) : null;
    if (guideHit) {
      const g = guideHit.guide;
      const action: Action = { type: "click", x: Math.round(guideHit.x / scale), y: Math.round(guideHit.y / scale) };
      let failed: string | null = null;
      try {
        await act(page, action, {});
      } catch (err) {
        failed = `执行失败：${(err as Error).message}`;
      }
      autoSteps += 1;
      const after = await waitStable(page);
      const diff = failed ? 0 : await frameDiff(frame, after);
      // 点引导常常只是换一块高亮、弹一个小框，有变化就算点到了
      const changed = !failed && diff >= NO_CHANGE;
      const off = guides!.done(g, changed);
      const animating = !frame.stable && !after.stable && diff < BIG_CHANGE;
      const result = resultText({ blocked: failed, macro: null, action, diff, animating });
      const label = `引导标识「${g.kind}」第 ${guides!.clicks} 次${off ? "（连续几次点了没反应，停用）" : ""}`;
      const rec: StepRecord = {
        step,
        auto: "guide",
        screen: "（引导）",
        screenType: "unknown",
        actType: "click",
        x: guideHit.x,
        y: guideHit.y,
        action: `${describeAction(scaleAction(action, scale))} 引导${g.kind}指的位置`,
        target: `引导${g.kind}指的位置`,
        expect: "",
        result,
        bigChange: diff >= BIG_CHANGE,
        expectMet: "unknown",
        events: takeEvents(),
        note: label,
      };
      memory.add(rec);
      if (changed) stuck.progress(step);
      console.log(`#${name} [guide] ${label}（像素差 ${guideHit.diff}/${guideHit.limit}${guideHit.angle ? `，图标转了 ${guideHit.angle}°` : ""}）| ${describeAction(action)} | ${result} | Lv${signals.level ?? "?"} | 不调用 AI`);
      await writeStep(step, { step, auto: "guide", hash, guide: { id: g.id, dist: guideHit.diff }, action, diff, result, record: rec });
      frame = after;
      continue;
    }

    // ── 问 AI ──
    /** 为什么这一帧要问 AI（脚本为什么没接住），以后 train 看它决定该补哪条规则 */
    const why = scriptEnd.has(config.stepIndex)
      ? `游戏脚本${scriptEnd.get(config.stepIndex)}`
      : purpose === "explore"
        ? "探索不用脚本"
        : "这一步没有脚本";
    await aiStep(why, name, hash);
  }

  const minutes = (Date.now() - startedAt) / 60000;
  const summary = {
    appId: config.appId,
    goalId: config.goalId,
    /** online：正式运行；practice / explore：练习局、探索局；selftest / verify：以前的自测局、验证局 */
    purpose,
    backend: backend.name,
    model: config.model.name,
    /** 截图像素尺寸 */
    shot: { width: config.browser.viewport.width * scale, height: config.browser.viewport.height * scale },
    startedAt: new Date(startedAt).toISOString(),
    minutes: Math.round(minutes * 10) / 10,
    steps: step,
    llmCalls,
    autoSteps,
    scriptSteps,
    costUsd: Math.round(cost * 10000) / 10000,
    level: signals.level,
    stopReason,
    /** 游戏脚本：每一步怎么结束的、规则表每条规则用了几次（第几步从 0 起） */
    script: scripts ? { steps: [...scriptEnd].map(([i, end]) => ({ goalStep: config.steps[i].id, end, rules: scriptRules.get(i) ?? null })) } : null,
    /** 引导标识：点了几次、中途停用的（连续点了没反应） */
    guides: guides ? { clicks: guides.clicks, off: [...guides.off] } : null,
    /** 每一步的结果（没写 steps 的目标只有一步） */
    goalSteps: stepResults,
    reports: signals.reports,
  };
  await writeFile(join(outDir, "run.json"), JSON.stringify(summary, null, 2));
  await writeFile(join(outDir, "memory.json"), JSON.stringify(memory, null, 2));
  const report = await writeReport(outDir).catch((err) => {
    console.log(`生成 HTML 回放失败：${(err as Error).message}`);
    return null;
  });
  console.log(
    `\n结束：${stopReason}。${step} 步（AI ${llmCalls} 次、系统自动 ${autoSteps} 步${scriptSteps ? `，其中游戏脚本 ${scriptSteps} 步` : ""}），${summary.minutes} 分钟，等价 $${summary.costUsd}，等级 ${signals.level ?? "?"}`,
  );
  console.log(`产物：${outDir}`);
  if (report) console.log(`回放：${report}`);
  if (tracker) {
    await tracker.finish();
    const html = await writeTrackingReport(outDir).catch((err) => {
      console.log(`生成打点校验报告失败：${(err as Error).message}`);
      return null;
    });
    if (html) console.log(`打点校验报告：${html}`);
  }

  if (!values.keep && !closed) await game.close();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
