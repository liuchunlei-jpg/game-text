/**
 * 第 4 步：自动玩。截图 → Claude → 守卫 → 执行，循环直到升级 / 超步数 / 超预算 / 超时。
 *
 * 用法：
 *   npx tsx src/main.ts goals/arifure-mvp.yaml [--max-steps 15] [--max-cost 1] [--profile dir] [--keep]
 *
 *   --max-steps / --max-cost  覆盖配置里的上限（测试时用小一点）
 *   --profile                 用持久化 profile 继续同一个账号；不加则每次都是新账号
 *   --keep                    结束后不关浏览器
 *
 * 按 Ctrl+C 会在当前这一步做完后停下，并照常写总结。
 * 产物在 sessions/<时间>-run/：NNNN.png（送给模型的图）、NNNN.mark.png（标注）、NNNN.json、run.json
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decide, makeBackend, toAction, type Decision } from "./brain.js";
import { act, describeAction, openGame, type Action } from "./browser.js";
import type { RepeatResult } from "./macro.js";
import { loadConfig } from "./config.js";
import { drawDecision, frameDiff, waitStable } from "./frames.js";
import { checkAction, type Verdict } from "./guard.js";
import { watchSignals } from "./signals.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");
try {
  process.loadEnvFile(join(AGENT_DIR, ".env"));
} catch {}

/** 最近几步带给模型 */
const RECENT_STEPS = 10;
/** 动作执行后画面变化低于它，就提示"几乎没变" */
const NO_CHANGE = 0.03;
/** 前后两帧都在动时，变化超过它才算真的切换了画面（战斗动画实测 2%～12%，界面切换 70% 以上） */
const ANIMATING_BIG_CHANGE = 0.3;
/** 重复检测：最近 REPEAT_WINDOW 步里同一界面、同一操作、位置相近（视口像素）出现 REPEAT_LIMIT 次就提醒 */
const REPEAT_WINDOW = 5;
const REPEAT_LIMIT = 3;
const REPEAT_NEAR_PX = 30;

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-steps": { type: "string" },
      "max-cost": { type: "string" },
      profile: { type: "string" },
      keep: { type: "boolean", default: false },
    },
  });
  if (!positionals[0]) {
    console.error("用法：npx tsx src/main.ts <goal.yaml> [--max-steps N] [--max-cost USD] [--profile dir] [--keep]");
    process.exit(1);
  }
  const config = await loadConfig(positionals[0]);
  if (values["max-steps"]) config.limits.maxSteps = Number(values["max-steps"]);
  if (values["max-cost"]) config.limits.maxCostUsd = Number(values["max-cost"]);
  const { maxSteps, maxCostUsd, maxMinutes } = config.limits;
  const target = config.success.levelGte;

  const backend = makeBackend(config);
  const outDir = join(AGENT_DIR, "sessions", `${timestamp()}-run`);
  await mkdir(outDir, { recursive: true });
  const startedAt = Date.now();

  console.log(`目标：升到 ${target} 级。上限：${maxSteps} 步 / $${maxCostUsd} / ${maxMinutes} 分钟。后端：${backend.name}`);
  console.log(`产物：${outDir}\n`);

  const game = await openGame(config, values.profile);
  const { page, context } = game;
  const signals = watchSignals(context, (r) => {
    if (r.level !== null) console.log(`    【上报】${r.type}：等级 ${r.level}`);
  });

  // 页面守卫：新开的窗口直接关掉
  context.on("page", (p) => {
    if (p !== page) {
      console.log(`    【守卫】关闭弹出窗口 ${p.url()}`);
      p.close().catch(() => {});
    }
  });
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
  context.on("close", () => (closed = true));

  const recent: string[] = [];
  const history: { screen: string; type: string; x: number | null; y: number | null }[] = [];
  let notes: string[] = [];
  let cost = 0;
  let step = 0;
  let stopReason = "";
  let frame = await waitStable(page);

  for (;;) {
    const minutes = (Date.now() - startedAt) / 60000;
    if (signals.level !== null && signals.level >= target) stopReason = `成功：等级 ${signals.level}`;
    else if (closed) stopReason = "浏览器被关闭";
    else if (stopRequested) stopReason = "手动停止";
    else if (step >= maxSteps) stopReason = `达到步数上限 ${maxSteps}`;
    else if (cost >= maxCostUsd) stopReason = `达到花费上限 $${maxCostUsd}`;
    else if (minutes >= maxMinutes) stopReason = `达到时间上限 ${maxMinutes} 分钟`;
    if (stopReason) break;

    // 页面守卫：离开游戏地址就拉回来
    if (!onGame()) {
      console.log(`    【守卫】页面离开了游戏（${page.url()}），返回`);
      await page.goto(config.url, { waitUntil: "domcontentloaded" });
      notes.push("页面刚才离开了游戏，系统已经自动返回游戏页面。");
      frame = await waitStable(page);
      continue;
    }

    step += 1;
    const name = String(step).padStart(4, "0");
    await writeFile(join(outDir, `${name}.png`), frame.png);

    let decision: Decision | null = null;
    let error: string | null = null;
    // 存进每步的 json，回放对比其他模型时用同样的上下文
    const situation = { recent: [...recent], stable: frame.stable, level: signals.level, notes: [...notes] };
    try {
      decision = await decide(backend, config, frame.png, situation);
      cost += decision.usage.costUsd;
    } catch (err) {
      error = (err as Error).message;
    }
    notes = [];

    let action: Action | null = null;
    let verdict: Verdict = { ok: true };
    if (!decision) {
      action = { type: "wait", ms: 2000 };
      notes.push("上一步 AI 调用失败，系统等待了 2 秒。");
    } else {
      action = toAction(decision.step, config);
      verdict = action ? checkAction(decision.step, action, config) : { ok: false, reason: "动作缺少坐标" };
      const marked = await drawDecision(frame.png, frame.width, frame.height, decision.step.elements, decision.step.action);
      await writeFile(join(outDir, `${name}.mark.png`), marked);
      if (!verdict.ok) {
        notes.push(`上一步想 ${decision.step.action.type}「${decision.step.action.target}」，被系统拦截：${verdict.reason}。请换一个操作。`);
      }
    }

    let macro: RepeatResult | null = null;
    if (action && verdict.ok) {
      try {
        macro = await act(page, action, {
          shouldStop: () => closed || stopRequested || (signals.level !== null && signals.level >= target),
        });
      } catch (err) {
        verdict = { ok: false, reason: `执行失败：${(err as Error).message}` };
      }
    }
    const after = await waitStable(page);
    const diff = verdict.ok ? await frameDiff(frame, after) : 0;
    const pct = (diff * 100).toFixed(1);
    // 前后两帧都没稳定时，小幅变化多半只是动画（战斗、引导波纹），不能说明动作起了作用
    const animating = !frame.stable && !after.stable && diff < ANIMATING_BIG_CHANGE;
    const macroText = macro
      ? {
          big_change: `连续点了 ${macro.taps} 次后画面大幅变化（${(macro.diff * 100).toFixed(0)}%），已停下`,
          max_taps: `连续点满 ${macro.taps} 次，画面没有大变化（${(macro.diff * 100).toFixed(0)}%），请看看是不是该换操作`,
          max_time: `连续点了 ${macro.taps} 次到达时间上限，画面没有大变化（${(macro.diff * 100).toFixed(0)}%）`,
          external: `连续点了 ${macro.taps} 次，系统停止（已达成目标或被中断）`,
        }[macro.stopReason]
      : "";
    const result = !verdict.ok
      ? `被拦截：${verdict.reason}`
      : macro
        ? macroText
        : action?.type === "wait"
        ? `等待完成，画面变化 ${pct}%`
        : animating
          ? `画面一直在动，没法从画面判断这一步有没有效果（变化 ${pct}%，多半只是动画）`
          : diff < NO_CHANGE
            ? `画面几乎没变（${pct}%），可能没点中或者这里不能点`
            : `画面有变化（${pct}%）`;

    // 重复检测：最近几步在同一界面反复做同一个操作，提醒换一个
    let repeatMsg = "";
    if (decision && action && verdict.ok) {
      const a = decision.step.action;
      history.push({ screen: decision.step.screen.name, type: a.type, x: a.x, y: a.y });
      if (history.length > REPEAT_WINDOW) history.shift();
      const near = REPEAT_NEAR_PX * config.browser.scale;
      const same = history.filter(
        (h) =>
          h.screen === decision.step.screen.name &&
          h.type === a.type &&
          (h.x === null || a.x === null || Math.hypot(h.x - a.x, (h.y ?? 0) - (a.y ?? 0)) <= near),
      ).length;
      if (same >= REPEAT_LIMIT && a.type !== "wait") {
        notes.push(
          `你最近 ${REPEAT_WINDOW} 步里已经 ${same} 次在「${decision.step.screen.name}」做同样的操作（${a.type} ${a.target}），没有明显进展。` +
            "这个操作多半不对：仔细看整个画面有没有引导手指、波纹圈或高亮按钮（包括底部导航栏和四个角），换一个操作。",
        );
        repeatMsg = `    【重复】同一操作 ${same} 次，已提醒 AI 下一步换操作`;
      }
    }

    const st = decision?.step;
    const line = st
      ? `#${step} ${st.screen.name} | ${describeAction(action)} ${st.action.target} | 预期：${st.action.expect} | 结果：${result}`
      : `#${step} AI 调用失败 | wait 2000ms | 结果：${result}`;
    recent.push(line);
    if (recent.length > RECENT_STEPS) recent.shift();

    const secs = decision ? (decision.ms / 1000).toFixed(1) : "-";
    console.log(
      `#${name} [${st?.screen.type ?? "error"}] ${st?.screen.name ?? error} | ${describeAction(action)} ${st?.action.target ?? ""} | ${result} | Lv${signals.level ?? "?"} | ${secs}s | 累计 $${cost.toFixed(3)}`,
    );
    if (st?.action.reason) console.log(`        理由：${st.action.reason}`);
    if (repeatMsg) console.log(repeatMsg);

    await writeFile(
      join(outDir, `${name}.json`),
      JSON.stringify(
        {
          step,
          level: signals.level,
          frame: { stable: frame.stable, ms: frame.ms },
          situation,
          decision,
          error,
          action,
          verdict,
          diff,
          result,
        },
        null,
        2,
      ),
    );
    frame = after;
  }

  const minutes = (Date.now() - startedAt) / 60000;
  const summary = {
    config: positionals[0],
    backend: backend.name,
    startedAt: new Date(startedAt).toISOString(),
    minutes: Math.round(minutes * 10) / 10,
    steps: step,
    costUsd: Math.round(cost * 10000) / 10000,
    level: signals.level,
    stopReason,
    reports: signals.reports,
  };
  await writeFile(join(outDir, "run.json"), JSON.stringify(summary, null, 2));
  console.log(`\n结束：${stopReason}。${step} 步，${summary.minutes} 分钟，等价 $${summary.costUsd}，等级 ${signals.level ?? "?"}`);
  console.log(`产物：${outDir}`);

  if (!values.keep && !closed) await game.close();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
