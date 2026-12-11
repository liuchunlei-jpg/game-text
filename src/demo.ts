/**
 * 录制人类演示：npm run g -- demo <appId> <goalId> [--port 8130] [--no-open] [--learn] [--grace 5]
 *
 * 人在本地的录制页面上玩，不直接点游戏窗口：录制页实时显示游戏画面（Chrome 的画面推流，CDP screencast），
 * 人在上面点、拖、长按、按键，程序用 page.mouse / page.keyboard 转发给游戏，同时录下来。
 * 不碰游戏页面（框架无关）；录下的动作和 AI、自动脚本用的是同一套（browser.ts 的 Action）。
 *
 * 每个动作存一帧，格式和 AI 跑的局一样，report.ts、template scan/dry 直接能读：
 *   NNNN.png       人按下去那一刻看到的画面（推流的最新一帧，转成 PNG）
 *   NNNN.mark.png  标出动作位置
 *   NNNN.json      goalStep、source: "human"、hash、action（视口坐标）、idleMs（按下前停了多久）、diff、record（截图坐标）
 *   run.json       purpose: "demo"、goalSteps（每一步成功没有）、reports
 *   report.html
 * 手势：抬起时离按下的位置超过 DRAG_MIN 算拖动，按住超过 PRESS_MIN 算长按，其余算点击。
 * 同一位置连点（至少 REPEAT_MIN 次、每次间隔不超过 REPEAT_GAP）存成 repeat，和 AI 的连点宏一样。
 *
 * 成功条件和分步目标与跑局一样（只看平台上报）：一步达成就进入下一步，下一步要刷新、换新号的由系统来做；
 * 全部达成后再录 --grace 秒（默认 5），这几秒的点击也照常录进去，然后结束。
 * 没达成也可以点「结束录制」或按 Ctrl+C；已经达成的步骤照样能用来写自动脚本。
 * 存在 runs/<appId>/<goalId>/demos/<时间>-run/，程序从不删除。录完照着它写自动脚本（docs/auto-onboarding.md）。
 * 要全程靠 AI 跑的目标，可以用 npm run g -- learn <appId> <goalId> 从演示提炼提示（learn-demo.ts）；加 --learn 录完直接接着学。
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CDPSession } from "playwright";
import sharp from "sharp";
import { describeAction, openGame, scaleAction, type Action, type Game } from "./browser.js";
import { loadConfig, stepConfig } from "./config.js";
import { drawDecision, frameDiff, type Frame } from "./frames.js";
import { dhash } from "./hash.js";
import type { StepRecord } from "./memory/run.js";
import { ROOT_DIR, runsDir } from "./paths.js";
import { learnDemos } from "./learn-demo.js";
import { writeReport } from "./report.js";
import { nextAccount, watchSignals, type Report } from "./signals.js";
import { capturePaths, describeSuccess, judge } from "./success.js";

try {
  process.loadEnvFile(join(ROOT_DIR, ".env"));
} catch {}

/** 抬起时离按下的位置超过它（视口 CSS 像素）算拖动 */
const DRAG_MIN = 10;
/** 按住超过它（ms）算长按 */
const PRESS_MIN = 500;
/** 同一位置（视口 CSS 像素）连点至少这么多次、每次间隔不超过 REPEAT_GAP，存成 repeat */
const SAME_POS = 24;
const REPEAT_MIN = 3;
const REPEAT_GAP = 3000;
/** 画面变化：低于它算几乎没变；超过它算换了画面（和 main.ts 一样） */
const NO_CHANGE = 0.03;
const BIG_CHANGE = 0.3;
/** 多久检查一次成功条件、页面有没有离开游戏 */
const CHECK_MS = 500;
/** 录制页取画面时最多挂起多久 */
const FRAME_POLL_MS = 15_000;
/** 录制页能转发的非字符按键 */
const KEYS = new Set(["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

const TARGET: Record<string, string> = {
  click: "人类演示：点击",
  press: "人类演示：长按",
  drag: "人类演示：拖动",
  key: "人类演示：按键",
  repeat: "人类演示：连点",
};

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const pctText = (d: number) => `${(d * 100).toFixed(1)}%`;

/** 游戏画面推流：保存最新一帧，录制页按序号来取 */
class Screencast {
  jpeg: Buffer | null = null;
  seq = 0;
  private waiters = new Set<() => void>();
  private cdp: CDPSession | null = null;

  async attach(game: Game): Promise<void> {
    await this.detach();
    const cdp = await game.context.newCDPSession(game.page);
    this.cdp = cdp;
    cdp.on("Page.screencastFrame", (f) => {
      cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      if (this.cdp !== cdp) return;
      this.jpeg = Buffer.from(f.data, "base64");
      this.seq += 1;
      for (const w of this.waiters) w();
      this.waiters.clear();
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80 });
  }

  async detach(): Promise<void> {
    const cdp = this.cdp;
    this.cdp = null;
    await cdp?.detach().catch(() => {});
  }

  /** 等到有比 after 新的一帧；超时返回 false */
  next(after: number, ms: number): Promise<boolean> {
    if (this.seq > after && this.jpeg) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        resolve(false);
      }, ms);
      this.waiters.add(done);
    });
  }
}

/** 录制页发来的输入 */
type Input = { kind: "down" | "move" | "up"; x: number; y: number } | { kind: "key"; key: string };

/** 还没写出去的一步：等下一步开始（或录制结束）时，用那时的画面算这一步之后画面变了多少 */
interface Pending {
  n: number;
  goalStep: string;
  action: Action;
  png: Buffer;
  hash: string;
  level: number | null;
  /** 按下的时刻 */
  at: number;
  /** 按下前离上一个动作结束停了多久（ms）：人在等什么 */
  idleMs: number;
  /** 按住多久（ms） */
  holdMs: number;
}

/** 已写出的一步：录制结束时把连点改成 repeat 要重写 */
interface Written {
  at: number;
  json: { goalStep: string; action: Action; record: StepRecord; [k: string]: unknown };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: "8130" },
      "no-open": { type: "boolean", default: false },
      learn: { type: "boolean", default: false },
      // 目标达成后再录几秒：人可以把升级、奖励等弹窗点掉，动作照样写进演示
      grace: { type: "string", default: "5" },
    },
  });
  const [appId, goalId] = positionals;
  if (!appId || !goalId) {
    console.error("用法：npm run g -- demo <appId> <goalId> [--port 8130] [--no-open] [--learn] [--grace 5]");
    process.exit(1);
  }
  const graceSec = Number(values.grace);
  if (!Number.isFinite(graceSec) || graceSec < 0) {
    console.error(`--grace 要是 0 或正数（秒）：${values.grace}`);
    process.exit(1);
  }
  const graceMs = Math.round(graceSec * 1000);
  let config = await loadConfig(appId, goalId);
  const scale = config.browser.scale;
  const view = config.browser.viewport;
  const shot = { width: view.width * scale, height: view.height * scale };
  const multi = config.steps.length > 1;
  const outDir = join(runsDir(config.appId, config.goalId, "demos"), `${timestamp()}-run`);
  await mkdir(outDir, { recursive: true });
  const startedAt = Date.now();

  const toPng = (jpeg: Buffer) => sharp(jpeg).resize(shot.width, shot.height, { fit: "fill" }).png().toBuffer();
  const asFrame = (png: Buffer): Frame => ({ png, width: shot.width, height: shot.height, view, stable: true, ms: 0, frames: 1, curve: [] });
  const nameOf = (n: number) => String(n).padStart(4, "0");

  console.log(`录制人类演示：${config.appId} / ${config.goalId}（${config.goalName}）`);
  config.steps.forEach((s, i) =>
    console.log(`  ${multi ? `${i + 1}. ${s.id}（${s.name}）：` : ""}${describeSuccess(s.success)}${s.act ? "" : "（不用操作，等上报）"}`),
  );
  console.log(`产物：${outDir}\n打开游戏…`);

  let game = await openGame(config);
  const screen = new Screencast();
  await screen.attach(game);

  // ── 上报、成功条件 ──
  const capture = capturePaths(config.steps.map((s) => s.success));
  const onReport = (r: Report) => {
    const vals = Object.entries(r.values ?? {}).map(([k, v]) => `${k}=${v}`);
    console.log(`    【上报】${r.type}${r.level !== null ? `：等级 ${r.level}` : ""}${vals.length ? `（${vals.join("，")}）` : ""}`);
  };
  const signals = watchSignals(game.context, onReport, capture);
  let stepReportStart = 0;
  let reportsTaken = 0;
  const takeEvents = () => {
    const ev = signals.reports.slice(reportsTaken).map((r) => r.type);
    reportsTaken = signals.reports.length;
    return ev;
  };
  const judgeStep = () =>
    judge(
      config.success,
      signals.reports.filter((r) => r.account === signals.account),
      signals.reports.slice(stepReportStart),
    );

  // ── 页面守卫：新开的窗口关掉；浏览器被人关掉就结束 ──
  /** 换新号时系统自己关浏览器，不算「浏览器被关闭」 */
  let switching = false;
  let finished = false;
  const guard = (g: Game) => {
    g.context.on("page", (p) => {
      if (p !== g.page) {
        console.log(`    【守卫】关闭弹出窗口 ${p.url()}`);
        p.close().catch(() => {});
      }
    });
    g.context.on("close", () => {
      if (g === game && !switching && !finished) void finish("浏览器被关闭");
    });
  };
  guard(game);
  const gameUrl = new URL(config.url);
  const onGame = () => {
    try {
      const u = new URL(game.page.url());
      return u.origin === gameUrl.origin && u.pathname === gameUrl.pathname;
    } catch {
      return false;
    }
  };

  // 输入、换步、结束都排队一个一个做，不会交错
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  };

  // ── 分步目标：每一步的起点和结果（和 main.ts 的 goalSteps 一样） ──
  let step = 0;
  let stepStartedAt = startedAt;
  let stepStartStep = 0;
  const stepResults: object[] = [];
  const stepTag = () => `第 ${config.stepIndex + 1}/${config.steps.length} 步「${config.steps[config.stepIndex].name}」`;
  const finishStep = (ok: boolean, reason: string) => {
    stepResults.push({
      id: config.steps[config.stepIndex].id,
      name: config.steps[config.stepIndex].name,
      ok,
      reason,
      steps: step - stepStartStep,
      minutes: Math.round(((Date.now() - stepStartedAt) / 60000) * 10) / 10,
      costUsd: 0,
      llmCalls: 0,
      scriptSteps: 0,
      hasScript: false,
      aiFrames: [],
      events: signals.reports.slice(stepReportStart).map((r) => r.type),
    });
    if (multi) console.log(`    【步骤】${stepTag()} ${reason}`);
  };

  /** 进入第 i 步：换配置，按 start 刷新页面或换新号 */
  const enterStep = async (i: number) => {
    config = stepConfig(config, i);
    const st = config.steps[i];
    stepReportStart = signals.reports.length;
    switching = true;
    gesture = null;
    try {
      if (st.start === "reload") {
        console.log("    【步骤】刷新页面");
        await game.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        await screen.attach(game);
      } else if (st.start === "new-account") {
        console.log("    【步骤】换新号：关掉浏览器，用全新的浏览器重新打开游戏");
        await screen.detach();
        await game.close().catch(() => {});
        nextAccount(signals);
        stepReportStart = signals.reports.length;
        game = await openGame(config);
        watchSignals(game.context, onReport, capture, signals);
        guard(game);
        await screen.attach(game);
      }
    } finally {
      switching = false;
    }
    stepStartedAt = Date.now();
    stepStartStep = step;
    console.log(`    【步骤】开始${stepTag()}：${describeSuccess(st.success)}${st.act ? "" : "（不用操作，等上报）"}`);
  };

  // ── 录动作 ──
  let pending: Pending | null = null;
  const written: Written[] = [];
  /** 上一个动作结束的时刻 */
  let lastActEnd = startedAt;
  /** 正在按住的手势；seen 是按下那一刻人看到的画面 */
  let gesture: { x: number; y: number; at: number; seen: Buffer | null; page: Game["page"] } | null = null;

  /** 当前画面（PNG）：推流的最新一帧；还没有就直接截图 */
  const currentPng = async () => (screen.jpeg ? toPng(screen.jpeg) : game.page.screenshot());

  const writeStep = async (w: Written) => {
    await writeFile(join(outDir, `${nameOf(w.json.record.step)}.json`), JSON.stringify(w.json, null, 2));
  };

  /** 写出上一步：after 是下一步开始（或录制结束）时的画面 */
  const flush = async (after: Buffer) => {
    const p = pending;
    if (!p) return;
    pending = null;
    const diff = await frameDiff(asFrame(p.png), asFrame(after));
    const shown = scaleAction(p.action, scale);
    const result = diff < NO_CHANGE ? `之后画面几乎没变（${pctText(diff)}）` : `之后画面变化 ${pctText(diff)}`;
    const record: StepRecord = {
      step: p.n,
      screen: "",
      screenType: "unknown",
      actType: p.action.type,
      x: "x" in shown ? shown.x : null,
      y: "y" in shown ? shown.y : null,
      action: `${describeAction(shown)} 人类演示`,
      target: p.action.type === "key" ? `${TARGET.key} ${p.action.key}` : TARGET[p.action.type],
      expect: "",
      result,
      bigChange: diff >= BIG_CHANGE,
      expectMet: "unknown",
      events: takeEvents(),
    };
    const w: Written = {
      at: p.at,
      json: { goalStep: p.goalStep, step: p.n, source: "human", level: p.level, hash: p.hash, action: p.action, idleMs: p.idleMs, holdMs: p.holdMs, diff, result, record },
    };
    written.push(w);
    await writeStep(w);
    const mark = {
      type: p.action.type,
      x: record.x,
      y: record.y,
      toX: "toX" in shown ? shown.toX : null,
      toY: "toY" in shown ? shown.toY : null,
    };
    await writeFile(join(outDir, `${nameOf(p.n)}.mark.png`), await drawDecision(p.png, shot.width, shot.height, [], mark));
  };

  /** 记下一个已经转发给游戏的动作；seen 是动作之前人看到的画面 */
  const record = async (action: Action, seen: Buffer | null, at: number, holdMs: number) => {
    const png = seen ? await toPng(seen) : await game.page.screenshot();
    await flush(png);
    step += 1;
    const n = step;
    await writeFile(join(outDir, `${nameOf(n)}.png`), png);
    pending = {
      n,
      goalStep: config.steps[config.stepIndex].id,
      action,
      png,
      hash: await dhash(png),
      level: signals.level,
      at,
      idleMs: Math.max(0, at - lastActEnd),
      holdMs,
    };
    lastActEnd = Date.now();
    const idle = pending.idleMs >= 2000 ? `（之前停了 ${(pending.idleMs / 1000).toFixed(1)} 秒）` : "";
    console.log(`#${nameOf(n)} ${multi ? `[${pending.goalStep}] ` : ""}${describeAction(action)}${idle}`);
  };

  const clampX = (x: number) => Math.min(view.width - 1, Math.max(0, Math.round(x)));
  const clampY = (y: number) => Math.min(view.height - 1, Math.max(0, Math.round(y)));

  /** 转发录制页的输入，返回错误信息（null 表示成功） */
  const handleInput = async (ev: Input): Promise<string | null> => {
    if (finished) return "录制已经结束";
    if (switching) return "系统正在刷新页面或换新号，稍等";
    const page = game.page;
    if (ev.kind === "key") {
      if (ev.key.length !== 1 && !KEYS.has(ev.key)) return `不支持的按键 ${ev.key}`;
      const seen = screen.jpeg;
      const at = Date.now();
      await page.keyboard.press(ev.key);
      await record({ type: "key", key: ev.key }, seen, at, 0);
      return null;
    }
    const [x, y] = [clampX(ev.x), clampY(ev.y)];
    if (ev.kind === "down") {
      gesture = { x, y, at: Date.now(), seen: screen.jpeg, page };
      await page.mouse.move(x, y);
      await page.mouse.down();
      return null;
    }
    if (!gesture || gesture.page !== page) return null; // 换了页面，丢掉半截手势
    await page.mouse.move(x, y);
    if (ev.kind === "move") return null;
    await page.mouse.up();
    const g = gesture;
    gesture = null;
    const holdMs = Date.now() - g.at;
    const moved = Math.hypot(x - g.x, y - g.y) > DRAG_MIN;
    const action: Action = moved
      ? { type: "drag", x: g.x, y: g.y, toX: x, toY: y }
      : holdMs >= PRESS_MIN
        ? { type: "press", x: g.x, y: g.y, ms: holdMs }
        : { type: "click", x: g.x, y: g.y };
    await record(action, g.seen, g.at, holdMs);
    return null;
  };

  /** 同一位置的连点改成 repeat（和 AI 的连点宏一样，点到画面大变化为止） */
  const markRepeats = async () => {
    const near = (a: Action, b: Action) =>
      a.type === "click" && b.type === "click" && Math.abs(a.x - b.x) <= SAME_POS && Math.abs(a.y - b.y) <= SAME_POS;
    let i = 0;
    let groups = 0;
    while (i < written.length) {
      let j = i + 1;
      while (
        j < written.length &&
        written[j].json.goalStep === written[i].json.goalStep &&
        near(written[j - 1].json.action, written[j].json.action) &&
        written[j].at - written[j - 1].at <= REPEAT_GAP
      )
        j++;
      if (written[i].json.action.type === "click" && j - i >= REPEAT_MIN) {
        groups += 1;
        for (const w of written.slice(i, j)) {
          const a = w.json.action as { x: number; y: number };
          w.json.action = { type: "repeat", x: a.x, y: a.y };
          const shown = scaleAction(w.json.action, scale);
          w.json.record = {
            ...w.json.record,
            actType: "repeat",
            action: `${describeAction(shown)} 人类演示`,
            target: TARGET.repeat,
            note: `同一位置连点 ${j - i} 次，存成 repeat`,
          };
          await writeStep(w);
        }
      }
      i = j;
    }
    if (groups) console.log(`连点：${groups} 处同一位置连点存成了 repeat`);
  };

  // ── 结束 ──
  let stopReason = "";
  /** 目标达成后补录到这个时刻（ms）；0 表示不在补录 */
  let graceUntil = 0;
  let resolveDone: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const finish = (reason: string) =>
    serial(async () => {
      if (finished) return;
      finished = true;
      if (!stopReason) {
        finishStep(false, reason);
        stopReason = reason;
      }
      await flush(await currentPng().catch(() => pending?.png ?? Buffer.alloc(0))).catch((err) => console.log(`写最后一步失败：${(err as Error).message}`));
      await markRepeats();
      resolveDone();
    });

  /** 定时检查：成功条件、页面有没有离开游戏 */
  const check = () =>
    serial(async () => {
      if (finished || switching) return;
      if (graceUntil) {
        // 目标已经达成，还在补录：继续收动作，时间到了才结束（不再拉回游戏页面，升级/结算页也可以录）
        if (Date.now() >= graceUntil) {
          console.log("\n补录结束");
          void finish(stopReason);
        }
        return;
      }
      const outcome = judgeStep();
      if (outcome?.ok && config.stepIndex + 1 < config.steps.length) {
        finishStep(true, outcome.reason);
        await enterStep(config.stepIndex + 1);
        return;
      }
      if (outcome) {
        finishStep(outcome.ok, outcome.reason);
        stopReason = !multi ? outcome.reason : outcome.ok ? `成功：${config.steps.length} 步全部完成` : `${stepTag()}${outcome.reason}`;
        console.log(`\n${outcome.ok ? "目标达成" : "目标失败"}：${stopReason}`);
        if (outcome.ok && graceMs > 0) {
          graceUntil = Date.now() + graceMs;
          console.log(`再录 ${graceSec} 秒（可以继续点掉升级、奖励等弹窗，动作会写进演示）`);
          return;
        }
        void finish(stopReason);
        return;
      }
      if (!onGame()) {
        console.log(`    【守卫】页面离开了游戏（${game.page.url()}），返回`);
        await game.page.goto(config.url, { waitUntil: "domcontentloaded" }).catch(() => {});
      }
    });
  const timer = setInterval(() => void check().catch(() => {}), CHECK_MS);

  process.on("SIGINT", () => {
    console.log("\n收到 Ctrl+C，结束录制");
    void finish("手动结束录制");
  });

  // ── 录制页 ──
  const html = await readFile(join(import.meta.dirname, "demo.html"), "utf8");
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: IncomingMessage) => {
    let s = "";
    for await (const c of req) s += c;
    return s;
  };
  const state = () => ({
    appId: config.appId,
    goalId: config.goalId,
    goalName: config.goalName,
    viewport: view,
    steps: config.steps.map((s, i) => ({
      id: s.id,
      name: s.name,
      act: s.act,
      success: describeSuccess(s.success),
      state: i < stepResults.length ? ((stepResults[i] as { ok: boolean }).ok ? "ok" : "fail") : i === config.stepIndex ? "now" : "todo",
    })),
    actions: step,
    level: signals.level,
    reports: signals.reports.slice(-8).map((r) => ({ t: r.t, type: r.type, level: r.level })),
    switching,
    finished,
    stopReason,
    /** 目标达成后还要补录几毫秒（>0 时录制页显示倒计时） */
    graceMsLeft: graceUntil ? Math.max(0, graceUntil - Date.now()) : 0,
    seconds: Math.round((Date.now() - startedAt) / 1000),
  });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
      } else if (req.method === "GET" && url.pathname === "/state") {
        json(res, 200, state());
      } else if (req.method === "GET" && url.pathname === "/frame") {
        if (finished) return json(res, 410, { error: "录制已经结束" });
        const after = Number(url.searchParams.get("after") ?? 0);
        if (!(await screen.next(after, FRAME_POLL_MS)) || !screen.jpeg) {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { "content-type": "image/jpeg", "x-seq": String(screen.seq), "cache-control": "no-store" });
        res.end(screen.jpeg);
      } else if (req.method === "POST" && url.pathname === "/input") {
        const ev = JSON.parse(await readBody(req)) as Input;
        const ok = ev.kind === "key" ? typeof ev.key === "string" : ["down", "move", "up"].includes(ev.kind) && Number.isFinite(ev.x) && Number.isFinite(ev.y);
        if (!ok) return json(res, 400, { error: "输入格式不对" });
        const err = await serial(() => handleInput(ev));
        json(res, err ? 409 : 200, err ? { error: err } : { ok: true });
      } else if (req.method === "POST" && url.pathname === "/finish") {
        void finish("手动结束录制");
        json(res, 200, { ok: true });
      } else {
        json(res, 404, { error: "没有这个地址" });
      }
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    }
  });
  const port = await new Promise<number>((resolve, reject) => {
    const listen = (p: number) => {
      server.once("error", (err: NodeJS.ErrnoException) => (err.code === "EADDRINUSE" && p !== 0 ? listen(0) : reject(err)));
      server.listen(p, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    };
    listen(Number(values.port));
  });
  const pageUrl = `http://127.0.0.1:${port}/`;
  console.log(`\n录制页：${pageUrl}`);
  console.log("在录制页上玩（点、拖、长按、按键都会转发给游戏并录下来）；不要直接点游戏窗口，那样录不到。");
  console.log("达成目标后自动结束；也可以在录制页点「结束录制」或在这里按 Ctrl+C。\n");
  if (!values["no-open"]) {
    const [cmd, args] =
      process.platform === "darwin" ? ["open", [pageUrl]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", pageUrl]] : ["xdg-open", [pageUrl]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }

  await done;
  clearInterval(timer);

  const minutes = Math.round(((Date.now() - startedAt) / 60000) * 10) / 10;
  const summary = {
    appId: config.appId,
    goalId: config.goalId,
    /** demo：人类演示（demo.ts） */
    purpose: "demo",
    backend: "human",
    model: null,
    shot,
    startedAt: new Date(startedAt).toISOString(),
    minutes,
    steps: step,
    llmCalls: 0,
    autoSteps: 0,
    scriptSteps: 0,
    costUsd: 0,
    level: signals.level,
    stopReason,
    goalSteps: stepResults,
    reports: signals.reports,
  };
  await writeFile(join(outDir, "run.json"), JSON.stringify(summary, null, 2));
  const report = await writeReport(outDir).catch((err) => {
    console.log(`生成 HTML 回放失败：${(err as Error).message}`);
    return null;
  });
  const okSteps = (stepResults as { ok: boolean }[]).filter((s) => s.ok).length;
  console.log(`\n结束：${stopReason}。${step} 个动作，${minutes} 分钟，等级 ${signals.level ?? "?"}${multi ? `，完成 ${okSteps}/${config.steps.length} 步` : ""}`);
  console.log(`产物：${outDir}`);
  if (report) console.log(`回放：${report}`);

  // 留一会儿给录制页取到「已结束」的状态
  await new Promise((r) => setTimeout(r, 1500));
  server.close();
  server.closeAllConnections();
  await screen.detach();
  await game.close().catch(() => {});

  if (!okSteps) {
    console.log("这局一步都没达成，不能用来写自动脚本");
  } else if (!values.learn) {
    console.log(`\n下一步：照着这局写自动脚本（docs/auto-onboarding.md）`);
  } else {
    // 录制时的 Ctrl+C 是"结束录制"；录完了换成直接退出（标过的帧每帧都已写盘，之后 learn 接着标）
    process.removeAllListeners("SIGINT");
    process.on("SIGINT", () => {
      console.log(`\n停止演示后学习；之后接着跑：npm run g -- learn ${config.appId} ${config.goalId}`);
      process.exit(130);
    });
    console.log(`\n━━━━ 演示后学习（npm run g -- learn ${config.appId} ${config.goalId}；不想现在跑按 Ctrl+C，之后再跑）━━━━`);
    await learnDemos(config.appId, config.goalId).catch((err) => console.error(`演示后学习失败：${(err as Error).message}`));
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
