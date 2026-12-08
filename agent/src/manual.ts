/**
 * 第 2～3 步：手动操作，验证"等画面稳定"、点击坐标，以及 AI 在真实画面上的判断。
 *
 * 用法：
 *   npx tsx src/manual.ts goals/arifure-mvp.yaml [--profile dir]
 *
 * 命令（坐标是截图上的像素；scale=2 时会自动除以 2 再点击）：
 *   c X Y           点击
 *   r X Y           连续点击，直到画面大幅变化或点满 10 次
 *   d X1 Y1 X2 Y2   拖动
 *   p X Y MS        长按 MS 毫秒
 *   k KEY           按键，如 k Escape
 *   w MS            等待
 *   s               不操作，只等画面稳定后截图
 *   t               让 AI 看当前画面，打印它的理解和建议动作（不执行），存 NNNN.think.png
 *   a               执行 AI 刚才建议的动作
 *   ta              t + a
 *   q               退出
 *
 * 每一帧存为 sessions/<时间>/NNNN.png；点击前的帧另存 NNNN.mark.png，标出点击位置；
 * steps.jsonl 记录每步的动作和稳定曲线（每帧变化像素占比），用来调阈值。
 */
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { decide, formatDecision, makeBackend, toAction, type Decision } from "./brain.js";
import { act, openGame, scaleAction, type Action } from "./browser.js";
import { loadConfig } from "./config.js";
import { watchSignals } from "./signals.js";
import { curveSummary, drawDecision, drawMark, waitStable, type Frame } from "./frames.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");
try {
  process.loadEnvFile(join(AGENT_DIR, ".env"));
} catch {}

const HELP = `命令：c X Y 点击 | r X Y 连续点击直到画面大变 | d X1 Y1 X2 Y2 拖动 | p X Y MS 长按 | k KEY 按键 | w MS 等待 | s 截图 | t AI 判断 | a 执行 AI 建议 | ta 判断并执行 | q 退出`;

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

type Command = Action | "shot" | "think" | "apply" | "thinkApply" | "quit" | "help";

function parseCommand(line: string): Command | null {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  const n = rest.map(Number);
  const ok = (k: number) => n.length === k && n.every(Number.isFinite);
  switch (cmd) {
    case "c":
      return ok(2) ? { type: "click", x: n[0], y: n[1] } : null;
    case "r":
      return ok(2) ? { type: "repeat", x: n[0], y: n[1] } : null;
    case "d":
      return ok(4) ? { type: "drag", x: n[0], y: n[1], toX: n[2], toY: n[3] } : null;
    case "p":
      return ok(3) ? { type: "press", x: n[0], y: n[1], ms: n[2] } : null;
    case "k":
      return rest.length === 1 ? { type: "key", key: rest[0] } : null;
    case "w":
      return ok(1) ? { type: "wait", ms: n[0] } : null;
    case "s":
      return "shot";
    case "t":
      return "think";
    case "a":
      return "apply";
    case "ta":
      return "thinkApply";
    case "q":
      return "quit";
    case "h":
    case "?":
      return "help";
    default:
      return null;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { profile: { type: "string" } },
  });
  if (!positionals[0]) {
    console.error("用法：npx tsx src/manual.ts <goal.yaml> [--profile dir]");
    process.exit(1);
  }
  const config = await loadConfig(positionals[0]);
  const game = await openGame(config, values.profile);
  const { page, context } = game;
  const signals = watchSignals(context, (r) => {
    if (r.level !== null) console.log(`\n【上报】${r.type}：等级 ${r.level}`);
  });
  const outDir = join(AGENT_DIR, "sessions", timestamp());
  await mkdir(outDir, { recursive: true });

  const backend = makeBackend(config);
  let thought: { frame: number; decision: Decision } | null = null;
  const recent: string[] = [];
  let aiCost = 0;

  let n = 0;
  const name = (i: number) => String(i).padStart(4, "0");
  const report = (f: Frame) =>
    `${f.stable ? "稳定" : "未稳定（超时）"} ${(f.ms / 1000).toFixed(1)}s，${f.frames} 帧：${curveSummary(f.curve)}`;

  const capture = async () => {
    const f = await waitStable(page);
    n += 1;
    await writeFile(join(outDir, `${name(n)}.png`), f.png);
    return f;
  };

  console.log(`已打开 ${config.url}，产物保存到 ${outDir}`);
  console.log("等待首帧稳定……");
  let current = await capture();
  console.log(`[${name(n)}] ${report(current)}`);
  console.log(HELP);

  let closed = false;
  context.on("close", () => {
    closed = true;
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  if (process.stdin.isTTY) rl.setPrompt("> "), rl.prompt();
  for await (const line of rl) {
    if (closed) break;
    if (!process.stdin.isTTY) console.log(`> ${line}`);
    const cmd = parseCommand(line);
    if (cmd === "quit") break;
    if (cmd === "help" || cmd === null) {
      if (cmd === null && line.trim()) console.log(`看不懂：${line}`);
      console.log(HELP);
    } else {
      try {
        let action: Action | "shot" | null = null;
        if (cmd === "think" || cmd === "thinkApply") {
          console.log("AI 思考中……");
          const decision = await decide(backend, config, current.png, { recent, stable: current.stable, level: signals.level });
          aiCost += decision.usage.costUsd;
          thought = { frame: n, decision };
          console.log(formatDecision(decision));
          console.log(`（本次运行 AI 累计等价 $${aiCost.toFixed(4)}）`);
          const { elements, action: proposed } = decision.step;
          const marked = await drawDecision(current.png, current.width, current.height, elements, proposed);
          await writeFile(join(outDir, `${name(n)}.think.png`), marked);
          await writeFile(join(outDir, `${name(n)}.think.json`), JSON.stringify(decision, null, 2));
        }
        if (cmd === "apply" || cmd === "thinkApply") {
          if (!thought || thought.frame !== n) {
            console.log("当前画面还没有 AI 判断，先用 t");
          } else {
            const st = thought.decision.step;
            action = toAction(st, config);
            if (!action) console.log("AI 给的动作缺少坐标，没法执行");
            else {
              recent.push(`${st.screen.name} | ${st.action.type} ${st.action.target} | 预期：${st.action.expect}`);
              if (recent.length > 5) recent.shift();
            }
          }
        } else if (cmd !== "think") {
          // 输入的是截图坐标，换算成视口坐标再执行
          action = cmd === "shot" ? cmd : scaleAction(cmd, 1 / config.browser.scale);
        }

        if (action) {
          const before = n;
          if (action !== "shot") {
            if (action.type === "click" || action.type === "repeat" || action.type === "drag" || action.type === "press") {
              const onShot = scaleAction(action, config.browser.scale) as typeof action;
              const marked = await drawMark(current.png, current.width, current.height, onShot);
              await writeFile(join(outDir, `${name(before)}.mark.png`), marked);
            }
            console.log(`执行 ${JSON.stringify(action)}`);
            const macro = await act(page, action);
            if (macro) console.log(`  宏：点了 ${macro.taps} 次，停止原因 ${macro.stopReason}，画面变化 ${(macro.diff * 100).toFixed(1)}%`);
          }
          current = await capture();
          console.log(`[${name(before)} → ${name(n)}] ${report(current)}`);
          await appendFile(
            join(outDir, "steps.jsonl"),
            JSON.stringify({
              before: `${name(before)}.png`,
              after: `${name(n)}.png`,
              action: action === "shot" ? null : action,
              byAi: cmd === "apply" || cmd === "thinkApply",
              stable: current.stable,
              ms: current.ms,
              curve: current.curve,
            }) + "\n",
          );
        }
      } catch (err) {
        console.log(`出错：${(err as Error).message}`);
      }
    }
    if (process.stdin.isTTY) rl.prompt();
  }
  rl.close();
  if (!closed) await game.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
