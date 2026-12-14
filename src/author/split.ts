/**
 * author 第 2 段（截模板）按画面拆开：每个画面一个小对话，几个同时跑，最后整体检查一遍，有冲突再开一个对话收尾。
 *
 * 为什么拆：一个对话把所有画面的模板截完要几十轮，每一轮都要重发前面所有的图和结果，花费按轮数的平方涨
 * （shinchan 18 个画面：54 轮、重发了 500 万 token）。拆开后每个对话只有自己画面的几张图、几轮就完，还能并行。
 *
 * 画面是第 1 段标好的（哪一帧是哪个画面），所以"这个模板该在哪些帧认出"每个对话各自就能判断，不依赖别的对话的进度。
 * 模板库和 plan.json 是共用的文件：所有工具排队执行（一把锁），模板记着是哪个画面的对话截的，别的对话不能改、不能删。
 */
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import sharp from "sharp";
import type { Config } from "../config.js";
import { emptyUsage, type Llm, type Usage } from "../llm/client.js";
import { image, runAgent, text, type AgentTool, type CheckResult, type RunResult } from "../llm/loop.js";
import { ROOT_DIR } from "../paths.js";
import { findCandidates, formatCandidates, type CandidateSet } from "../script/candidates.js";
import { formatScanExpect, planCoverage, readPlan, scanExpect, type Plan, type PlanScreen } from "../script/check.js";
import { checkTemplates } from "./checks.js";
import { grid } from "./prepare.js";
import { templatesPrompt } from "./prompts.js";
import { frameFile, planPath, templateList, templateTools, type AuthorCtx, type ScreenScope } from "./tools.js";

/** 一个画面的对话最多几轮 */
const SCREEN_MAX_TURNS = 12;

/** 排队执行：共用的 plan.json、templates.json 一次只让一个工具读写 */
function mutex() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

const jpeg = (file: string) => sharp(file).jpeg({ quality: 82 }).toBuffer();

/** 这个画面有模板、它用到的模板没有漏认错认 */
async function checkScreen(c: AuthorCtx, screen: string): Promise<CheckResult> {
  const plan = await readPlan(planPath(c));
  const s = plan.screens.find((x) => x.name === screen);
  if (!s?.templates?.length) return { ok: false, report: `「${screen}」还没有模板：crop_template 截一个（screens 不写就是这个画面）` };
  const r = await scanExpect(c.app, plan, [...s.templates, ...(s.maybe ?? [])]);
  const bad = r.templates.filter((t) => t.missed.length || t.wrong.length);
  const report = formatScanExpect({ ...r, unlabeled: [], duplicated: [], missingFrames: [], unknownTemplates: r.unknownTemplates.filter((n) => s.templates!.includes(n) || s.maybe?.includes(n)) });
  return { ok: !bad.length, report: bad.length ? report : `「${screen}」的模板检查通过\n${report}` };
}

function screenLine(s: PlanScreen): string {
  return `- 「${s.name}」帧 ${s.frames.join("、")}${s.wait ? "（等着就行）" : ""}：${s.what ?? ""}`;
}

/** 这个画面的候选框：它自己的帧当"该一样的"，别的画面的帧当"该不一样的" */
async function screenCandidates(c: AuthorCtx, plan: Plan, s: PlanScreen): Promise<CandidateSet | undefined> {
  const nums = s.frames.filter((f): f is number => typeof f === "number");
  if (!nums.length) return undefined;
  const cov = await planCoverage(plan);
  const mine = new Set(nums.map((n) => frameFile(c, n)));
  const others = cov.frames.filter((f) => !mine.has(f.png) && cov.screenOf.has(f.id) && !cov.screenOf.get(f.id)!.some((x) => x.name === s.name)).map((f) => ({ png: f.png, label: cov.screenOf.get(f.id)![0].name }));
  return findCandidates([...mine], others).catch(() => undefined);
}

async function screenPrompt(c: AuthorCtx, s: PlanScreen, all: PlanScreen[], cand?: CandidateSet): Promise<BetaContentBlockParam[]> {
  const nums = s.frames.filter((f): f is number => typeof f === "number");
  const out: BetaContentBlockParam[] = [
    text(
      `你负责的画面：「${s.name}」\n` +
        `- 帧：${s.frames.join("、")}\n- 怎么认：${s.what ?? "（没写）"}\n- 做什么：${s.do ?? "（没写）"}` +
        `${s.tapAreas ? `\n- 点这些区域都行：${JSON.stringify(s.tapAreas)}` : ""}${s.wait ? "\n- 这个画面不用点，等着就行（也要有模板，脚本才知道该等）" : ""}\n\n` +
        `全部画面（别的画面由别的对话同时在截；你的模板在它们的帧上不应该认出，除非那个画面上也有同一个东西）：\n${all.map(screenLine).join("\n")}\n\n` +
        `现在已有的模板（别的对话还会接着加，随时可以 list_templates）：\n${await templateList(c.app)}`,
    ),
  ];
  // 开头就给这个画面的图：第一帧加网格读坐标，最后一帧原图（看哪些东西每帧都在）
  if (nums.length) out.push(text(`帧 ${nums[0]}（加了网格）`), image(await jpeg(await grid(frameFile(c, nums[0]))), "image/jpeg"));
  if (nums.length > 1) out.push(text(`帧 ${nums[nums.length - 1]}`), image(await jpeg(frameFile(c, nums[nums.length - 1])), "image/jpeg"));
  if (cand?.candidates.length)
    out.push(
      text(
        `程序算好的候选框（画在帧 ${nums[0]} 上）：每一块在这个画面的 ${cand.sameFrames} 帧上都一样、在别的画面的同一位置长得不一样。` +
          `挑一个落在固定 UI 上的（标题字、按钮、图标、面板边角），crop_template 写 candidate 编号就行；都不合适再自己写 frame + box。\n${formatCandidates(cand)}`,
      ),
      image(await sharp(cand.image).jpeg({ quality: 82 }).toBuffer(), "image/jpeg"),
    );
  out.push(text(`请给「${s.name}」截模板。`));
  return out;
}

export interface SplitOptions {
  c: AuthorCtx;
  config: Config;
  llm: Llm;
  /** 整段的花费上限、收尾对话的轮数上限 */
  maxCostUsd: number;
  maxTurns: number;
  /** 同时跑几个对话 */
  parallel: number;
  /** 会话记录的前缀：<prefix>-<序号>-<画面>.json、<prefix>-final.json */
  transcriptPrefix: string;
  log?: (line: string) => void;
}

export async function splitTemplates(o: SplitOptions): Promise<RunResult> {
  const { c } = o;
  const log = o.log ?? ((l: string) => console.log(l));
  const plan = await readPlan(planPath(c));
  const lock = mutex();
  const owned = new Map<string, string>();
  const usage = emptyUsage();
  const add = (u: Usage) => {
    usage.inputTokens += u.inputTokens;
    usage.outputTokens += u.outputTokens;
    usage.cacheReadTokens += u.cacheReadTokens;
    usage.cacheWriteTokens += u.cacheWriteTokens;
    usage.costUsd += u.costUsd;
  };
  let turns = 0;
  const system = await templatesPrompt(o.config, true);
  const locked = (tools: AgentTool[]): AgentTool[] => tools.map((t) => ({ ...t, run: (input: unknown) => lock(() => t.run(input)) }));

  // 已经有模板、检查也过的画面不用再做（重跑、接着做时）
  const todo: PlanScreen[] = [];
  for (const s of plan.screens) if (!(await checkScreen(c, s.name)).ok) todo.push(s);
  log(`按画面拆开截模板：${plan.screens.length} 个画面，要做 ${todo.length} 个，同时 ${o.parallel} 个对话`);

  const failed: string[] = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= todo.length) return;
      const s = todo[i];
      if (usage.costUsd >= o.maxCostUsd) {
        failed.push(s.name);
        continue;
      }
      const cand = await lock(() => screenCandidates(c, plan, s));
      const scope: ScreenScope = { screen: s.name, owned, candidates: cand };
      const slug = s.name.replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 30);
      try {
        const r = await runAgent({
          llm: o.llm,
          system,
          prompt: await screenPrompt(c, s, plan.screens, cand),
          tools: locked(templateTools(c, scope)),
          maxTurns: Math.min(o.maxTurns, SCREEN_MAX_TURNS),
          maxCostUsd: Math.max(0.05, o.maxCostUsd / 5),
          transcript: `${o.transcriptPrefix}-${String(i + 1).padStart(2, "0")}-${slug}.json`,
          check: () => lock(() => checkScreen(c, s.name)),
          maxChecks: 2,
          log: (l) => log(`[${s.name}] ${l}`),
        });
        add(r.usage);
        turns += r.turns;
        if (!r.ok) failed.push(s.name);
      } catch (err) {
        log(`[${s.name}] 出错：${(err as Error).message}`);
        failed.push(s.name);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel, todo.length)) }, worker));

  let check = await checkTemplates(c);
  log(`各画面做完（${turns} 轮，$${usage.costUsd.toFixed(2)}）${failed.length ? `，没做完的：${failed.join("、")}` : ""}；整体检查${check.ok ? "通过" : "没通过"}`);
  if (check.ok) return { ok: true, reason: "检查通过", turns, usage, finalText: `按画面拆开截的模板，${todo.length} 个对话`, check };

  // 收尾：画面之间有冲突（一个画面的模板在另一个画面上也认出）或者有画面没做完，开一个看得到全局的对话修
  if (usage.costUsd >= o.maxCostUsd) return { ok: false, reason: `到了花费上限 $${o.maxCostUsd}`, turns, usage, finalText: "", check };
  log(`收尾：开一个对话修整体检查没过的地方\n${check.report}`);
  const r = await runAgent({
    llm: o.llm,
    system: await templatesPrompt(o.config),
    prompt:
      // 只给 plan.json、模板清单和检查结果（不带时间线、plan.md）：收尾要好多轮，开头的东西每一轮都重发
      `各画面的模板已经分别截过了，现在整体检查没通过。\n\n现在的 plan.json（${relative(ROOT_DIR, planPath(c))}）：\n${await readFile(planPath(c), "utf8")}\n\n` +
      `已有的模板（list_templates 的结果）：\n${await templateList(c.app)}\n\n整体检查的结果：\n${check.report}\n\n` +
      `只修有问题的地方：一个模板在别的画面上也认出时，看那个画面上是不是真有这个东西（有就写进那个画面的 templates 或 maybe），不是就换一块重截。没问题的模板别动。`,
    tools: templateTools(c),
    maxTurns: o.maxTurns,
    maxCostUsd: o.maxCostUsd - usage.costUsd,
    transcript: `${o.transcriptPrefix}-final.json`,
    check: () => checkTemplates(c),
    log: (l) => log(`[收尾] ${l}`),
  });
  add(r.usage);
  check = r.check ?? check;
  return { ...r, turns: turns + r.turns, usage, check };
}
