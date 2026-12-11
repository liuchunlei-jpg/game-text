/**
 * 自动玩。截图 → Claude → 守卫 → 执行，循环直到达成目标 / 超步数 / 超预算 / 超时 / 卡死。
 *
 * 用法：
 *   npx tsx src/main.ts <appId> <goalId> [--max-steps 15] [--max-cost 1] [--profile dir] [--keep] [--no-knowledge]
 *
 *   配置在 games/<appId>.yaml，goalId 是其中 goals 下的一个 key
 *
 *   --max-steps / --max-cost  覆盖配置里的上限（测试时用小一点）
 *   --profile                 用持久化 profile 继续同一个账号；不加则每次都是新账号
 *   --keep                    结束后不关浏览器
 *   --no-knowledge            不用跨局知识（knowledge/<appId>/），用来对比；也不回放
 *   --no-replay               不按回放脚本（knowledge/<appId>/<goalId>/replay.json）执行，每步都问 AI，用来对比
 *   --no-guides               不认引导标识（knowledge/<appId>/guides/），用来对比
 *   --no-script               不按游戏脚本（knowledge/<appId>/<goalId>/script.ts）执行，用来对比
 *   --purpose <用途>          online（默认，正式运行）；训练传入 practice（练习：和正式运行一样开着回放，对不上才问 AI）、
 *                             explore（探索：不回放，除非 --replay-steps）；以前还有 selftest（自测）、verify（验证）、regress（线上回归）。
 *                             只影响回放和 run.json 里记的用途
 *   --replay-steps <id,id>    探索时只回放这些步骤（训练里已掌握的），其余步骤每步都问 AI
 *   --out <目录>              这一局的目录建在这个目录下
 *   --run-dir <目录>          这一局的目录就用它（训练、验证传入，并行跑时才认得出哪个目录是哪一局）
 *   --slot <n>                并行跑局时的第几个窗口（从 0 起）：浏览器窗口按它并排摆开，不互相挡住
 *
 * 跨局知识只读：由 build-knowledge.ts 从存档离线生成，跑局时不写回。
 * 正式运行时，有回放脚本就先按脚本走（不调用 AI），对不上才问 AI；探索局不回放（--replay-steps 列出的步骤除外）。
 * 有游戏脚本（script.ts，见 src/script/game.ts）的步骤按游戏脚本走，不用回放脚本：脚本认不出的画面交给 AI 做一步再回到脚本，
 * 脚本结束了成功条件还没满足，剩下的交给 AI。探索局不用游戏脚本。
 *
 * 按 Ctrl+C 会在当前这一步做完后停下，并照常写总结。
 * 产物在 runs/<appId>/<goalId>/sessions/<时间>-run/（不加 --out 时；不用于生成知识），训练的局在训练目录下，路径见 paths.ts：
 * NNNN.png（送给模型的图）、NNNN.mark.png（标注）、NNNN.json、run.json、memory.json、report.html（HTML 回放，见 report.ts）
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decide, makeBackend, toAction, type Decision, type Situation } from "./brain.js";
import { act, describeAction, openGame, scaleAction, type Action } from "./browser.js";
import { loadConfig, stepConfig } from "./config.js";
import { drawDecision, frameDiff, grab, waitStable, type Frame } from "./frames.js";
import { checkAction, type Verdict } from "./guard.js";
import { Guides } from "./guide.js";
import { dhash, hamming } from "./hash.js";
import type { RepeatResult } from "./macro.js";
import { Knowledge, type Match } from "./memory/knowledge.js";
import { RunMemory, type StepRecord } from "./memory/run.js";
import { loadReplay, Replayer } from "./replay.js";
import { writeReport } from "./report.js";
import { capturePaths, describeSuccess, judge } from "./success.js";
import type { Step } from "./schema.js";
import { nextAccount, watchSignals, type Report } from "./signals.js";
import { StuckDetector, type StuckSign } from "./stuck.js";
import { goalKnowledgeDir, knowledgeDir, ROOT_DIR, runsDir } from "./paths.js";
import { Game, ScriptStop, type Host, type ScriptFn } from "./script/game.js";
import { loadScript } from "./script/load.js";
import { formatRuleHits } from "./script/rules.js";
import { Templates, templatesDir } from "./script/templates.js";

try {
  process.loadEnvFile(join(ROOT_DIR, ".env"));
} catch {}

/** 最近几步带给模型 */
const RECENT_STEPS = 10;
/** 动作执行后画面变化低于它，就提示"几乎没变" */
const NO_CHANGE = 0.03;
/** 变化超过它才算真的切换了画面（战斗动画实测 2%～12%，界面切换 70% 以上） */
const BIG_CHANGE = 0.3;
/** 已知加载画面：不问 AI，每次等这么久；连续最多跳过这么久，之后让 AI 看一眼 */
const LOADING_WAIT_MS = 2000;
const LOADING_SKIP_MAX_MS = 30_000;
/** 回放：画面对不上下一步时最多等多久再交给 AI。第一步之前有漫画、加载，等得久一些 */
const REPLAY_FIRST_WAIT_MS = 60_000;
const REPLAY_WAIT_MS = 15_000;
/** 有画面规则时：两次规则之间可能隔很久（战斗中两次选卡之间），最多等这么久 */
const REPLAY_RULE_WAIT_MS = 60_000;
/** 回放等待时画面连续这么久没变化（游戏在等玩家操作，不是在播动画、打仗），不再等，交给 AI。第一步之前不算（加载、漫画） */
const REPLAY_STILL_MS = 8_000;
/**
 * 回放等待时，画面的指纹和静止起点相差不超过它，像素再怎么变也算"没动"：原地循环的动画（飘着的烟雾、角色呼吸）像素一直在变，
 * 但画面结构不变，游戏其实在等操作。shinchan 实测：点了没反应、马上重试的同一画面指纹差 0～15（烟雾、打字），
 * 翻开盲盒、对话换一句 23 以上，切画面 56 以上。没有这一条时，恶作剧房间的烟雾让每局都白等满 60 秒
 */
const STILL_HASH_DIST = 16;
/** 回放等待时多久看一次画面 */
const REPLAY_POLL_MS = 1000;
/** 一段回放走完、成功条件还没满足时，先等上报这么久再交给 AI：平台上报常比画面晚几秒到 */
const REPLAY_END_WAIT_MS = 10_000;

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const pctText = (d: number) => `${(d * 100).toFixed(1)}%`;

/** 终端颜色：输出到终端才加（训练、play 的子进程继承终端也算）；重定向到文件、设了 NO_COLOR 就不加，FORCE_COLOR 强制加 */
const COLOR = !process.env.NO_COLOR && (!!process.env.FORCE_COLOR || !!process.stdout.isTTY);
const AI_LINE = "1;36"; // 调用 AI 的帧：粗体青色
const AI_REASON = "36"; // AI 给的理由：青色
const AI_FAIL = "1;31"; // AI 调用失败：粗体红色
const paint = (code: string, s: string) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);

/** 动作执行后的结果描述（给日志和"最近几步"记忆） */
function resultText(o: { blocked: string | null; macro: RepeatResult | null; action: Action | null; diff: number; animating: boolean }): string {
  const { macro, diff } = o;
  if (o.blocked) return `被拦截：${o.blocked}`;
  if (macro) {
    const p = (macro.diff * 100).toFixed(0);
    return {
      big_change: `连续点了 ${macro.taps} 次后画面大幅变化（${p}%），已停下`,
      max_taps: `连续点满 ${macro.taps} 次，画面没有大变化（${p}%），请看看是不是该换操作`,
      max_time: `连续点了 ${macro.taps} 次到达时间上限，画面没有大变化（${p}%）`,
      external: `连续点了 ${macro.taps} 次，系统停止（已达成目标或被中断）`,
    }[macro.stopReason];
  }
  const pct = pctText(diff);
  if (o.action?.type === "wait") return `等待完成，画面变化 ${pct}`;
  // 前后两帧都没稳定时，小幅变化多半只是动画（战斗、引导波纹），不能说明动作起了作用
  if (o.animating) return `画面一直在动，没法从画面判断这一步有没有效果（变化 ${pct}，多半只是动画）`;
  if (diff < NO_CHANGE) return `画面几乎没变（${pct}），可能没点中或者这里不能点`;
  return `画面有变化（${pct}）`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-steps": { type: "string" },
      "max-cost": { type: "string" },
      profile: { type: "string" },
      keep: { type: "boolean", default: false },
      "no-knowledge": { type: "boolean", default: false },
      "no-replay": { type: "boolean", default: false },
      "no-guides": { type: "boolean", default: false },
      "no-script": { type: "boolean", default: false },
      purpose: { type: "string", default: "online" },
      "replay-steps": { type: "string" },
      out: { type: "string" },
      "run-dir": { type: "string" },
      slot: { type: "string" },
    },
  });
  const [appId, goalId] = positionals;
  if (!appId || !goalId) {
    console.error(
      "用法：npx tsx src/main.ts <appId> <goalId> [--max-steps N] [--max-cost USD] [--profile dir] [--keep] [--no-knowledge] [--no-replay] [--no-guides] [--no-script] [--purpose online|practice|explore|selftest|verify|regress] [--replay-steps id,id] [--out 目录 | --run-dir 目录] [--slot n]",
    );
    process.exit(1);
  }
  /** 当前这一步的配置（分步目标换步时换成下一步的，见 enterStep） */
  let config = await loadConfig(appId, goalId);
  if (values["max-steps"]) config.limits.maxSteps = Number(values["max-steps"]);
  if (values["max-cost"]) config.limits.maxCostUsd = Number(values["max-cost"]);
  const { maxSteps, maxCostUsd, maxMinutes } = config.limits;
  const scale = config.browser.scale;

  const backend = makeBackend(config);
  const purpose = values.purpose as string;
  if (!["online", "practice", "explore", "selftest", "verify", "regress"].includes(purpose)) {
    console.error(`--purpose 只能是 online、practice、explore、selftest、verify、regress：${purpose}`);
    process.exit(1);
  }
  /** 探索时只回放这些步骤；null：按用途决定（探索不回放，其他都回放） */
  const replayOnly = values["replay-steps"] !== undefined ? new Set(values["replay-steps"].split(",").filter(Boolean)) : null;
  const parentDir = values.out ? resolve(values.out) : runsDir(config.appId, config.goalId, "sessions");
  const outDir = values["run-dir"] ? resolve(values["run-dir"]) : join(parentDir, `${timestamp()}-run`);
  const slot = values.slot !== undefined ? Number(values.slot) : undefined;
  await mkdir(outDir, { recursive: true });
  const startedAt = Date.now();

  const knowledge = values["no-knowledge"]
    ? null
    : await Knowledge.load(knowledgeDir(config.appId), {
        width: config.browser.viewport.width * scale,
        height: config.browser.viewport.height * scale,
      });
  const replay =
    knowledge && !values["no-replay"] && (purpose !== "explore" || replayOnly?.size)
      ? await loadReplay(join(goalKnowledgeDir(config.appId, config.goalId), "replay.json"))
      : null;
  /** 引导标识（手指等）：和回放脚本一样，探索时不用（让 AI 自己玩、积累数据） */
  const guides =
    knowledge && !values["no-guides"] && purpose !== "explore" ? await Guides.load(join(knowledgeDir(config.appId), "guides")) : null;
  /** 游戏脚本：每个 step 一个函数；探索时不用 */
  const scripts =
    knowledge && !values["no-script"] && purpose !== "explore" ? await loadScript(goalKnowledgeDir(config.appId, config.goalId), config.goalId) : null;
  const templates = scripts ? await Templates.load(templatesDir(knowledgeDir(config.appId))) : null;
  /** 每个 step 一个回放器（用到才建）；没有这一段的 step 为 null，全程问 AI。有游戏脚本的 step 不回放 */
  const replayers = new Map<string, Replayer>();
  const replayerFor = (i: number): Replayer | null => {
    const id = config.steps[i].id;
    if (scripts?.has(id)) return null;
    if (purpose === "explore" && !replayOnly?.has(id)) return null;
    const seg = replay?.segments.find((s) => s.goalStep === id);
    if (!seg) return null;
    if (!replayers.has(id)) replayers.set(id, new Replayer(seg));
    return replayers.get(id)!;
  };
  let replayer = replayerFor(0);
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
  console.log(
    knowledge
      ? knowledge.version
        ? `跨局知识（只读）：${config.appId} 版本 ${knowledge.version}，${knowledge.screens.length} 个界面、${knowledge.transitions.length} 条跳转、${knowledge.facts.length} 条经验、${knowledge.routeLines(config.goalId).length ? "有" : "没有"}这个目标的路线`
        : `跨局知识：${config.appId} 还没有生成过（用 build-knowledge.ts 生成）`
      : "跨局知识：关闭",
  );
  console.log(
    replay
      ? `回放脚本（${replay.builtAt}）：${replay.segments.map((s) => `${multi ? `${s.goalStep} ` : ""}${s.steps.length} 步（来自 ${s.sources.length} 局）`).join("，")}，对不上才问 AI`
      : purpose !== "explore" && knowledge && !values["no-replay"]
        ? "回放脚本：这个目标还没有（用 build-knowledge.ts 生成）"
        : "回放脚本：不用",
  );
  if (guides) console.log(`引导标识：${guides.names}，回放脚本对不上时画面上认出来就点，不问 AI`);
  if (scripts) console.log(`游戏脚本：${[...scripts.keys()].join("、")}（${templates!.names.length} 个画面模板），这些步骤按脚本走，不回放`);
  console.log(`产物：${outDir}\n`);

  let game = await openGame(config, values.profile, slot);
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
  /** 按回放脚本执行的步（算在 autoSteps 里） */
  let replaySteps = 0;
  /** 按游戏脚本执行的步（算在 autoSteps 里） */
  let scriptSteps = 0;
  /** 每一步的游戏脚本跑过了没有、怎么结束的（第几步 → 结束原因） */
  const scriptEnd = new Map<number, string>();
  /** 规则表脚本：每一步里每条规则用了几次 */
  const scriptRules = new Map<number, Record<string, number>>();
  /** 回放：为了等下一步，已经等了多久；等满了就交给 AI，直到画面再次对上脚本 */
  let replayWaitMs = 0;
  let replayGaveUp = false;
  /** 回放交给 AI 的原因（replayGaveUp 时有） */
  let replayGaveUpWhy = "";
  /** 这一段回放走完后，已经等过上报了 */
  let replayEndWaited = false;
  let step = 0;
  let stopReason = "";
  /** 连续跳过加载画面的累计等待 */
  let loadingSkipMs = 0;
  let frame = await waitStable(page);
  const nameOf = (n: number) => String(n).padStart(4, "0");

  const writeStep = (n: number, data: object) =>
    writeFile(join(outDir, `${nameOf(n)}.json`), JSON.stringify({ goalStep: config.steps[config.stepIndex].id, ...data }, null, 2));

  // ── 分步目标：每一步的起点和结果 ──
  let stepStartedAt = startedAt;
  let stepStartStep = 0;
  let stepStartCost = 0;
  let stepStartLlm = 0;
  let stepStartReplay = 0;
  let stepStartScript = 0;
  /** 这一步里调用了 AI 的帧（验证报告用：可回放的步骤调用了 AI，说明游戏可能更新了） */
  let stepAiFrames: { frame: number; screen: string; why: string }[] = [];
  const stepResults: {
    id: string;
    name: string;
    ok: boolean;
    reason: string;
    steps: number;
    minutes: number;
    costUsd: number;
    llmCalls: number;
    replaySteps: number;
    scriptSteps: number;
    /** 这一步有没有回放脚本 */
    hasReplay: boolean;
    /** 这一步有没有游戏脚本 */
    hasScript: boolean;
    aiFrames: { frame: number; screen: string }[];
    /** 这一步期间收到的平台上报（类型，按时间顺序） */
    events: string[];
  }[] = [];
  const stepTag = () => `第 ${config.stepIndex + 1}/${config.steps.length} 步「${config.steps[config.stepIndex].name}」`;
  const finishStep = (ok: boolean, reason: string) => {
    stepResults.push({
      id: config.steps[config.stepIndex].id,
      name: config.steps[config.stepIndex].name,
      ok,
      reason,
      steps: step - stepStartStep,
      minutes: Math.round(((Date.now() - stepStartedAt) / 60000) * 10) / 10,
      costUsd: Math.round((cost - stepStartCost) * 10000) / 10000,
      llmCalls: llmCalls - stepStartLlm,
      replaySteps: replaySteps - stepStartReplay,
      scriptSteps: scriptSteps - stepStartScript,
      hasReplay: replayer !== null,
      hasScript: !!scripts?.has(config.steps[config.stepIndex].id),
      aiFrames: stepAiFrames,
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
      game = await openGame(config, undefined, slot); // 不用 --profile：全新的浏览器就是新账号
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
    stepStartReplay = replaySteps;
    stepStartScript = scriptSteps;
    stepAiFrames = [];
    loadingSkipMs = 0;
    replayer = replayerFor(i);
    replayWaitMs = 0;
    replayGaveUp = false;
    replayEndWaited = false;
    stuck.progress(step);
    notes.push(`第 ${config.stepIndex} 步「${prev.name}」已完成。${how}现在开始第 ${i + 1} 步「${st.name}」。`);
    console.log(`    【步骤】开始${stepTag()}：${stepLine(st)}`);
    frame = await waitStable(page);
  };

  /** 卡住自救。返回自救后的新画面（没有执行动作时返回 null） */
  const recover = async (lvl: number, sign: StuckSign, st: Step | undefined, rec: StepRecord): Promise<Frame | null> => {
    const tried = sign.tried.length ? `已经试过：${sign.tried.join("；")}。` : "";
    if (lvl === 1) {
      notes.push(
        `【卡住】${sign.detail}。${tried}这些操作多半不对，请换一个完全不同的操作：` +
          "仔细看整个画面有没有引导手指、波纹圈或高亮按钮（包括底部导航栏和四个角），或者关闭弹窗、返回上一级。",
      );
      rec.note = `卡住（${sign.kind}），已提醒 AI`;
      console.log(`    【卡住】${sign.detail} → 1 级：提醒 AI 换操作`);
      return null;
    }
    if (lvl >= 4) {
      stopReason = `卡住且自救无效：${sign.detail}`;
      console.log(`    【卡住】${sign.detail} → 4 级：停止`);
      return null;
    }

    // 2 级点关闭 / Escape，3 级刷新页面；作为一个系统步记录
    step += 1;
    let what: string;
    let action: Action;
    if (lvl === 2) {
      const blocked = (label: string) => config.safety.blockKeywords.some((k) => label.includes(k));
      const close = st?.elements.find((e) => e.kind === "close" && !blocked(e.label));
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
    notes.push(`【卡住】${sign.detail}。${tried}系统为了脱困，刚才${what}。请重新观察画面，换一个思路。`);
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

  /** 问 AI 做一步，对着当前画面 frame：name、hash 是这一帧（已经记了步数、存了截图）；why：为什么要问 AI */
  const aiStep = async (why: string, name: string, hash: string): Promise<void> => {
      const cands: Match[] = knowledge?.candidates(hash) ?? [];
      const match = cands[0] ?? null;
      const screenHint: string[] = [];
      if (knowledge && cands.length) {
        const list = cands.map((m) => `「${m.entry.name}」（${m.entry.type}，指纹差 ${m.dist}/256）`).join("、");
        screenHint.push(
          cands.length === 1
            ? `这一帧和以前见过的界面${list}${match.dist <= 8 ? "几乎一样" : "很像"}。`
            : `这一帧像以前见过的这几个界面之一（越靠前越像）：${list}。`,
          "指纹只看大致布局，分辨不出引导手指、小弹窗这类小变化，是哪个界面以你看到的画面为准。",
        );
        for (const m of cands) {
          const tr = knowledge.transitionsFrom(m.entry.name, cands.length === 1 ? 6 : 3);
          if (tr.length) screenHint.push(`以前在「${m.entry.name}」上做过的操作：`, ...tr.map((t) => `- ${t}`));
        }
      }
      const situation: Situation = {
        recent: memory.recentLines(RECENT_STEPS),
        stable: frame.stable,
        level: signals.level,
        state: memory.stateLines(),
        screenHint,
        routes: knowledge?.routeLines(config.goalId) ?? [],
        facts: knowledge?.relevantFacts(match?.entry.name ?? null) ?? [],
        episodes: memory.episodes.slice(-4),
        notes: [...notes],
      };
      notes = [];

      let decision: Decision | null = null;
      let error: string | null = null;
      try {
        decision = await decide(backend, config, frame.png, situation);
        cost += decision.usage.costUsd;
        llmCalls += decision.attempts;
      } catch (err) {
        error = (err as Error).message;
        llmCalls += 2;
      }
      const st = decision?.step;

      // ── 记账：上一步的预期、界面名、子目标（fact / screen 记忆留在存档里，由 build-knowledge.ts 离线汇总） ──
      let screen = st ? st.screen.name : "（AI 调用失败）";
      let progress = reportProgress;
      reportProgress = false;
      if (st) {
        const prev = memory.setPrevExpect(st.prevExpectMet);
        if (knowledge) screen = knowledge.resolveName(hash, st.screen.name, st.screen.type);
        const lastRec = memory.records[memory.records.length - 1];
        // 新界面：本局没见过，而且是画面大变化后到达的
        if (!memory.seenScreens.has(screen) && (lastRec?.bigChange ?? true)) progress = true;
        if (prev?.expectMet === "yes") {
          const before = memory.records.filter((r) => !r.auto && r.step < prev.step).pop();
          if (before?.expectMet === "yes") progress = true;
        }
        for (const m of st.memoryWrites) if (m.scope === "subgoal") memory.addSubgoal(m.key, m.text);
      }
      if (progress) stuck.progress(step);

      // ── 动作：换算、守卫、执行 ──
      let action: Action | null = null;
      let verdict: Verdict = { ok: true };
      if (!st) {
        action = { type: "wait", ms: 2000 };
        notes.push("上一步 AI 调用失败，系统等待了 2 秒。");
      } else {
        action = toAction(st, config);
        verdict = action ? checkAction(st, action, config) : { ok: false, reason: "动作缺少坐标" };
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
      stepAiFrames.push({ frame: step, screen, why });

      const secs = decision ? (decision.ms / 1000).toFixed(1) : "-";
      const met = st ? { yes: "✓", no: "✗", unknown: "?" }[st.prevExpectMet] : "";
      // 调用了 AI 的行在终端里高亮（失败标红），一眼分出哪些步花了钱
      console.log(
        paint(
          st ? AI_LINE : AI_FAIL,
          `#${name} [${st?.screen.type ?? "error"}] ${screen}${st && screen !== st.screen.name ? `（AI 叫它「${st.screen.name}」）` : ""}` +
            ` | 上步预期${met} | ${describeAction(action)} ${st?.action.target ?? error ?? ""} | ${result} | Lv${signals.level ?? "?"} | ${secs}s | 累计 $${cost.toFixed(3)}`,
        ),
      );
      if (st?.action.reason) console.log(paint(AI_REASON, `        理由：${st.action.reason}`));

      // ── 卡住检测与自救 ──
      let recovered: Frame | null = null;
      const sign = stuck.check(memory.records);
      if (sign) recovered = await recover(stuck.escalate(step), sign, st, rec);

      await writeStep(step, {
        step,
        level: signals.level,
        frame: { stable: frame.stable, ms: frame.ms },
        hash,
        match: match ? { name: match.entry.name, dist: match.dist } : null,
        why,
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
    return { name, hash: await dhash(frame.png) };
  };

  /** 该停下的原因（成功条件以外的：浏览器关了、手动停止、上限）；没有返回 null */
  const limitReason = (): string | null => {
    const minutes = (Date.now() - startedAt) / 60000;
    const sl = config.steps[config.stepIndex].limits;
    const stepMinutes = (Date.now() - stepStartedAt) / 60000;
    if (closed) return "浏览器被关闭";
    if (stopRequested) return "手动停止";
    if (step >= maxSteps) return `达到步数上限 ${maxSteps}`;
    if (cost >= maxCostUsd) return `达到花费上限 $${maxCostUsd}`;
    if (minutes >= maxMinutes) return `达到时间上限 ${maxMinutes} 分钟`;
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
          const animating = !frame.stable && !after.stable && diff < BIG_CHANGE;
          const result = resultText({ blocked: failed, macro: null, action, diff, animating });
          const shown = scaleAction(action, scale);
          const screen = knowledge?.identify(hash)?.entry.name ?? "（未知画面）";
          const rec: StepRecord = {
            step,
            auto: "script",
            screen,
            screenType: knowledge?.byName(screen)?.type ?? "unknown",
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
          await writeStep(step, { step, auto: "script", hash, script: { label, ...info }, action, diff, result, record: rec });
          frame = after;
          return { diff };
        },
        ai: async (why) => {
          frame = await waitStable(page);
          const { name, hash } = await newStep();
          await aiStep(why, name, hash);
        },
        stop: () => stopReason || (decided() ? "成功条件有了结果" : null) || limitReason(),
        level: () => signals.level,
        wait: (ms) => page.waitForTimeout(ms).catch(() => {}),
        log: (text) => console.log(`    【脚本】${text}`),
        templates: templates!,
        guides,
        knowledge,
      }
    : null;

  /** 跑这一步的游戏脚本；结束（走完、停下、出错）后记下原因，剩下的交给主循环（AI） */
  const runScript = async (fn: ScriptFn): Promise<void> => {
    const i = config.stepIndex;
    scriptEnd.set(i, "还在跑");
    console.log(`    【脚本】开始${multi ? stepTag() : ""}：按游戏脚本走，认不出的画面才问 AI`);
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
        stopReason = !multi ? outcome.reason : outcome.ok ? `成功：${config.steps.length} 步全部完成` : `${stepTag()}${outcome.reason}`;
      } else stopReason = limitReason() ?? "";
      if (stopReason && !outcome) finishStep(false, stopReason);
    }
    if (stopReason) break;

    // 不调用 AI 的目标：只等上报
    if (!config.act) {
      await page.waitForTimeout(REPLAY_POLL_MS).catch(() => {});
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

    const { name, hash } = await newStep();

    // ── 已知的加载画面：不问 AI，直接等 ──
    const loading = knowledge?.isKnownLoading(hash) ?? null;
    if (loading && loadingSkipMs + LOADING_WAIT_MS <= LOADING_SKIP_MAX_MS) {
      loadingSkipMs += LOADING_WAIT_MS;
      autoSteps += 1;
      await page.waitForTimeout(LOADING_WAIT_MS);
      const after = await waitStable(page);
      const diff = await frameDiff(frame, after);
      const rec: StepRecord = {
        step,
        auto: "loading",
        screen: loading.entry.name,
        screenType: "loading",
        actType: "wait",
        x: null,
        y: null,
        action: `wait ${LOADING_WAIT_MS}ms`,
        target: "加载",
        expect: "",
        result: `等待完成，画面变化 ${pctText(diff)}`,
        bigChange: diff >= BIG_CHANGE,
        expectMet: "unknown",
        events: takeEvents(),
      };
      memory.add(rec);
      console.log(`#${name} [loading] ${loading.entry.name}（已知，指纹差 ${loading.dist}）| 系统等待 ${LOADING_WAIT_MS}ms，不调用 AI | ${rec.result}`);
      await writeStep(step, { step, auto: "loading", hash, match: { name: loading.entry.name, dist: loading.dist }, record: rec });
      frame = after;
      continue;
    }
    loadingSkipMs = 0;

    // ── 引导标识：回放脚本对不上时，画面上有认识的引导图标（手指等）就点它，不问 AI ──
    const replayHit = !!replayer && !replayer.exhausted && ((!replayer.finished && replayer.pick(hash) !== null) || replayer.pickRule(hash) !== null);
    const guideHit = guides?.active && !replayHit ? await guides.find(frame.png) : null;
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
      const screen = knowledge?.identify(hash)?.entry.name ?? "（未知画面）";
      const rec: StepRecord = {
        step,
        auto: "replay",
        screen,
        screenType: knowledge?.byName(screen)?.type ?? "unknown",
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
      await writeStep(step, { step, auto: "replay", hash, replay: { guide: g.id, dist: guideHit.diff }, action, diff, result, record: rec });
      frame = after;
      continue;
    }

    // ── 回放脚本：对上固定步骤或画面规则就直接执行，不问 AI ──
    if (replayer && !replayer.exhausted) {
      const stopNow = () => closed || stopRequested || decided();
      // 先对固定步骤，再对规则（段内规则优先于全局规则）。段内规则做的动作（掷骰子反复按 GO）已经不在固定顺序里，
      // 这一段里剩下的固定步骤都是更具体的画面（对话、领奖、被气泡挡住的 GO），对上了就该做那一步
      const pick = replayer.finished ? null : replayer.pick(hash);
      const rule = pick ? null : replayer.pickRule(hash);
      if (pick || rule) {
        const rs = pick ? pick.step : rule!.rule;
        const action = rs.action;
        let macro: RepeatResult | null = null;
        let failed: string | null = null;
        try {
          macro = await act(page, action, { shouldStop: stopNow });
        } catch (err) {
          failed = `执行失败：${(err as Error).message}`;
        }
        replayWaitMs = 0;
        replayGaveUp = false;
        replaySteps += 1;
        autoSteps += 1;
        const after = await waitStable(page);
        const diff = failed ? 0 : await frameDiff(frame, after);
        const changed = diff >= BIG_CHANGE || macro?.stopReason === "big_change";
        if (pick) replayer.done(pick.index);
        const ruleOff = !pick && replayer.ruleDone(rule!.rule, changed);
        const animating = !frame.stable && !after.stable && diff < BIG_CHANGE;
        const result = resultText({ blocked: failed, macro, action, diff, animating });
        const shown = scaleAction(action, scale);
        const total = replayer.segment.steps.length;
        const how = !pick ? "" : pick.offset === 0 ? "" : pick.offset < 0 ? "（重试）" : `（跳过 ${pick.offset} 步）`;
        const label = pick
          ? `回放第 ${pick.index + 1}/${total} 步${how}`
          : `${rule!.rule.window ? "段内规则" : "画面规则"}「${Replayer.ruleKey(rule!.rule)}」第 ${replayer.ruleExecs} 次${ruleOff ? "（这条规则连续几次做了没反应，停用）" : ""}`;
        const rec: StepRecord = {
          step,
          auto: "replay",
          screen: rs.screen,
          screenType: knowledge?.byName(rs.screen)?.type ?? "unknown",
          actType: action.type,
          x: "x" in shown ? shown.x : null,
          y: "y" in shown ? shown.y : null,
          action: `${describeAction(shown)} ${rs.target}`,
          target: rs.target,
          expect: "",
          result,
          bigChange: changed,
          expectMet: "unknown",
          events: takeEvents(),
          note: label,
        };
        memory.add(rec);
        stuck.progress(step);
        const dist = pick ? pick.dist : rule!.dist;
        console.log(
          `#${name} [replay] ${label} ${rs.screen}（指纹差 ${dist}）| ${describeAction(action)} ${rs.target} | ${result} | Lv${signals.level ?? "?"} | 不调用 AI`,
        );
        const info = pick ? { index: pick.index, dist, offset: pick.offset } : { rule: Replayer.ruleKey(rule!.rule), dist, ...(rule!.rule.window ? { local: true } : {}) };
        await writeStep(step, { step, auto: "replay", hash, replay: info, action, diff, result, record: rec });
        frame = after;
        continue;
      }
      if (!replayGaveUp) {
        // 对不上：等画面变成脚本里的样子（漫画、加载、过场），或者出现规则界面；等太久再交给 AI。
        // 有画面规则时两次规则之间可能隔很久（比如战斗中两次选卡之间），等得久一些
        const budget = replayer.pos === 0 ? REPLAY_FIRST_WAIT_MS : replayer.hasRules ? REPLAY_RULE_WAIT_MS : REPLAY_WAIT_MS;
        const t0 = Date.now();
        let cur = frame;
        let found = false;
        // 画面静止的起点：和它比变化不到 NO_CHANGE 算没动
        let still = frame;
        let stillHash = hash;
        let stillSince = t0;
        let idle = false;
        while (replayWaitMs + (Date.now() - t0) < budget && !stopNow()) {
          await page.waitForTimeout(REPLAY_POLL_MS);
          cur = await waitStable(page);
          const h = await dhash(cur.png);
          if ((!replayer.finished && replayer.pick(h)) || replayer.pickRule(h) || (guides?.active && (await guides.find(cur.png)))) {
            found = true;
            break;
          }
          if ((await frameDiff(still, cur)) >= NO_CHANGE && hamming(h, stillHash) > STILL_HASH_DIST) {
            still = cur;
            stillHash = h;
            stillSince = Date.now();
          } else if (replayer.pos > 0 && Date.now() - stillSince >= REPLAY_STILL_MS) {
            idle = true;
            break;
          }
        }
        const waited = Date.now() - t0;
        replayWaitMs += waited;
        if (!found && !stopNow()) {
          replayGaveUp = true;
          const at = replayer.finished ? "画面规则" : `回放第 ${replayer.pos + 1} 步`;
          replayGaveUpWhy = idle ? `画面不动、对不上${at}` : `等太久对不上${at}`;
        }
        autoSteps += 1;
        const secs = (waited / 1000).toFixed(1);
        const what = replayer.finished ? "画面规则" : `回放第 ${replayer.pos + 1} 步`;
        const result = found
          ? `等了 ${secs} 秒，画面对上了脚本`
          : stopNow()
            ? `等了 ${secs} 秒，停止`
            : idle
              ? `等了 ${secs} 秒，画面 ${REPLAY_STILL_MS / 1000} 秒没动（在等操作），交给 AI`
              : `累计等了 ${(replayWaitMs / 1000).toFixed(0)} 秒仍对不上，交给 AI`;
        const rec: StepRecord = {
          step,
          auto: "replay",
          screen: knowledge?.identify(hash)?.entry.name ?? "（未知画面）",
          screenType: "unknown",
          actType: "wait",
          x: null,
          y: null,
          action: `等画面对上${what}`,
          target: "回放",
          expect: "",
          result,
          bigChange: (await frameDiff(frame, cur)) >= BIG_CHANGE,
          expectMet: "unknown",
          events: takeEvents(),
        };
        memory.add(rec);
        console.log(`#${name} [replay] 画面对不上${what}，系统等待 | ${result}`);
        await writeStep(step, { step, auto: "replay", hash, replay: { waitingFor: replayer.pos, waitedMs: waited, found }, record: rec });
        frame = cur;
        continue;
      }
    }

    // ── 这一段回放走完了，成功条件还没满足：上报常比画面晚几秒，先等一会儿，等不到再交给 AI ──
    if (replayer?.exhausted && !replayEndWaited) {
      replayEndWaited = true;
      const t0 = Date.now();
      while (Date.now() - t0 < REPLAY_END_WAIT_MS && !closed && !stopRequested && !decided()) {
        await page.waitForTimeout(REPLAY_POLL_MS).catch(() => {});
      }
      const waited = Date.now() - t0;
      const found = decided();
      autoSteps += 1;
      const cur = await waitStable(page);
      const secs = (waited / 1000).toFixed(1);
      const result = found ? `等了 ${secs} 秒，等到了上报` : `等了 ${secs} 秒没等到上报，交给 AI`;
      const rec: StepRecord = {
        step,
        auto: "replay",
        screen: knowledge?.identify(hash)?.entry.name ?? "（未知画面）",
        screenType: "unknown",
        actType: "wait",
        x: null,
        y: null,
        action: "回放脚本走完了，等上报",
        target: "回放",
        expect: "",
        result,
        bigChange: (await frameDiff(frame, cur)) >= BIG_CHANGE,
        expectMet: "unknown",
        events: takeEvents(),
      };
      memory.add(rec);
      console.log(`#${name} [replay] 回放脚本走完了，系统等上报 | ${result}`);
      await writeStep(step, { step, auto: "replay", hash, replay: { end: true, waitedMs: waited, found }, record: rec });
      frame = cur;
      continue;
    }

    // ── 组装记忆，问 AI ──
    /** 为什么这一帧要问 AI（回放为什么没接住），训练看它决定该学什么 */
    const why = scriptEnd.has(config.stepIndex)
      ? `游戏脚本${scriptEnd.get(config.stepIndex)}`
      : !replayer
      ? purpose === "explore"
        ? "探索不回放"
        : "这一步没有回放脚本"
      : replayer.exhausted
        ? replayer.finished && replayer.rulesOff
          ? "回放走完了，画面规则都停用了"
          : "回放走完了"
        : replayGaveUp
          ? replayGaveUpWhy || "对不上回放"
          : "对不上回放";
    await aiStep(why, name, hash);
  }

  const minutes = (Date.now() - startedAt) / 60000;
  const summary = {
    appId: config.appId,
    goalId: config.goalId,
    /** online：正式运行；practice / explore：训练的练习局、探索局；selftest / verify：以前的自测局、验证局（早期的 knowledge：生成知识用的局） */
    purpose,
    /** 探索局里回放的步骤（训练里已掌握的） */
    replayStepIds: replayOnly ? [...replayOnly] : undefined,
    backend: backend.name,
    model: config.model.name,
    /** 截图像素尺寸：build-knowledge.ts 用它换算坐标 */
    shot: { width: config.browser.viewport.width * scale, height: config.browser.viewport.height * scale },
    startedAt: new Date(startedAt).toISOString(),
    minutes: Math.round(minutes * 10) / 10,
    steps: step,
    llmCalls,
    autoSteps,
    replaySteps,
    scriptSteps,
    costUsd: Math.round(cost * 10000) / 10000,
    level: signals.level,
    stopReason,
    knowledge: knowledge ? { version: knowledge.version } : null,
    /** 回放：每一段的步数、走到了第几步（只列这局进入过的 step） */
    replay: replay
      ? {
          builtAt: replay.builtAt,
          segments: [...replayers].map(([goalStep, r]) => ({
            goalStep,
            steps: r.segment.steps.length,
            reached: r.pos,
            rules: r.segment.rules?.length ?? 0,
            ruleExecs: r.ruleExecs,
            rulesOff: r.rulesOff,
            /** 中途停用的规则（连续做了没反应） */
            offRules: [...r.offRules],
            /** 段内规则各执行了几次 */
            localRules: r.localCounts,
          })),
        }
      : null,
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
    `\n结束：${stopReason}。${step} 步（AI ${llmCalls} 次、系统自动 ${autoSteps} 步${replaySteps ? `，其中回放 ${replaySteps} 步` : ""}${scriptSteps ? `，其中游戏脚本 ${scriptSteps} 步` : ""}），${summary.minutes} 分钟，等价 $${summary.costUsd}，等级 ${signals.level ?? "?"}`,
  );
  console.log(`产物：${outDir}`);
  if (report) console.log(`回放：${report}`);

  if (!values.keep && !closed) await game.close();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
