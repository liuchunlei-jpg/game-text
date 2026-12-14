/**
 * train 第 ③④ 步：把一个漏洞交给模型修，再由程序验收（docs/auto-onboarding.md「train」）。
 *
 * 每个漏洞一次新的对话：脚本全文、plan.md、那条漏洞的说明和截图（交给 AI 的帧用标了框的 mark.png）。
 * 工具都是我们自己写的函数，没有 shell：看图、改模板、读写脚本、在演示上空跑、按 plan 检查模板、写 hints。
 *
 * 修改前把 autoscripts/<app>/ 和 hints 快照到 temp/，验收退步就整份还原，绝不把改坏的东西留下。
 */
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Config } from "../config.js";
import { emptyUsage, type Llm } from "../llm/client.js";
import { image, runAgent, text, tool, type AgentTool, type CheckResult, type RunResult } from "../llm/loop.js";
import { autoScriptDir, gameHintsPath, goalScriptDir, ROOT_DIR, runsDir } from "../paths.js";
import { dry, formatDry, formatFrame, formatScanExpect, planCoverage, readPlan, runFrames, scanExpect, checkCase } from "../script/check.js";
import { addAlt, cropTemplate, findText, formatSurvey, listTemplates, pickThreshold, removeTemplate, setTemplate, surveyGap, surveyTemplate, TEMPLATE_NAME, templateProblems, type SurveyFrame } from "../script/edit.js";
import { loadScript, scriptPath } from "../script/load.js";
import { seededState } from "../script/rules.js";
import { Templates, templatesDir } from "../script/templates.js";
import { grid, zoom } from "../author/prepare.js";
import { candidateBox, editScriptTool, READABLE, relClick, templateList, typecheckScript } from "../author/tools.js";
import { findCandidates, formatCandidates, type CandidateSet } from "../script/candidates.js";
import { formatHole, type Hole } from "./holes.js";
import { disputeCase, expectText, readCases, type Case } from "./cases.js";
import { CAUSE_STEPS, CAUSE_TEXT, CAUSE_TOOLS, CAUSES, fixPrompt, PLAYBOOK, type Cause } from "./prompts.js";

export interface TrainCtx {
  app: string;
  goal: string;
  /** 这一轮的局目录（绝对路径） */
  runDirs: string[];
  /** dry 用的演示（绝对路径） */
  demos: string[];
  /** plan.json（绝对路径；没有就是 null） */
  planFile: string | null;
}

export interface Baseline {
  /** 演示空跑对上的帧数；没有演示是 null */
  dry: { matched: number; total: number } | null;
  /** 有漏认/错认的模板数（加上 plan 里写了还没截的）；没有 plan 是 null */
  badTemplates: number | null;
  /** 修改前的脚本全文和规则名（没有脚本是 null）：验收时看改动是不是只在这条漏洞附近 */
  script: string | null;
  rules: string[];
  /** 修改前每个模板的定义（JSON）：验收时只查这次新截、改过的模板参数合不合理 */
  templates: Map<string, string>;
}

/** 脚本里所有步骤的规则名 */
async function ruleNames(ctx: TrainCtx): Promise<string[]> {
  const scripts = await loadScript(goalScriptDir(ctx.app, ctx.goal), ctx.goal, { fresh: true }).catch(() => null);
  return [...(scripts?.values() ?? [])].flatMap((fn) => ((fn as unknown as { rules?: { name: string }[] }).rules ?? []).map((r) => r.name));
}

/** 原文里有多少行在新文里没了（被改、被删）：最长公共子序列之外的行数，空行不算 */
export function changedLines(before: string, after: string): number {
  const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
  const a = lines(before);
  const b = lines(after);
  let prev = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Uint32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  return a.length - prev[b.length];
}

/** 修一条漏洞最多动原脚本这么多行（按原脚本非空行数的比例，至少 MIN 行）、最多让这么多条原有规则消失 */
const SCOPE_RATIO = 0.25;
const SCOPE_MIN_LINES = 40;
const SCOPE_MAX_GONE_RULES = 2;

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** 给模型看的图用 JPEG：截图一张上 MB，每轮都要重发整段对话 */
const jpeg = (input: Buffer | string) => sharp(input).jpeg({ quality: 82 }).toBuffer();
/** 一次最多看几张图 */
const MAX_IMAGES = 8;

/** 训练用的演示：plan.json 里写的，没有就用最近一局有动作的演示 */
export async function demosFor(app: string, goal: string, planFile: string | null): Promise<string[]> {
  const out: string[] = [];
  if (planFile) {
    try {
      for (const d of (await readPlan(planFile)).demos) {
        const abs = resolve(ROOT_DIR, d);
        // 只拿第一局：dry 是顺序喂帧，把几局拼起来脚本状态会乱
        if (await exists(abs)) {
          out.push(abs);
          break;
        }
      }
    } catch {
      // plan 坏了：按没有 plan 处理
    }
  }
  if (out.length) return out;
  const root = runsDir(app, goal, "demos");
  for (const name of (await readdir(root).catch(() => [] as string[])).sort().reverse()) {
    const abs = join(root, name);
    if ((await runFrames([abs]).catch(() => [])).some((f) => f.action)) return [abs];
  }
  return [];
}

/** 修改前的基线：验收时比它不能退步 */
export async function baseline(ctx: TrainCtx): Promise<Baseline> {
  let d: Baseline["dry"] = null;
  if (ctx.demos.length) {
    try {
      const r = await dry(ctx.app, ctx.goal, ctx.demos, { fresh: true });
      d = { matched: r.matched, total: r.total };
    } catch {
      // 现在的脚本就空跑不了：不拿它当基线，由 check 报错
    }
  }
  let bad: number | null = null;
  if (ctx.planFile) {
    try {
      const r = await scanExpect(ctx.app, await readPlan(ctx.planFile));
      bad = r.templates.filter((t) => t.missed.length || t.wrong.length).length + r.unknownTemplates.length;
    } catch {
      // plan 有问题：不检查这一项
    }
  }
  const script = await readFile(scriptPath(goalScriptDir(ctx.app, ctx.goal)), "utf8").catch(() => null);
  const templates = new Map((await listTemplates(ctx.app)).map((t) => [t.name, JSON.stringify(t)]));
  return { dry: d, badTemplates: bad, script, rules: script === null ? [] : await ruleNames(ctx), templates };
}

/** 修一个洞时的用例状态 */
interface CaseState {
  cases: Case[];
  /** 这个洞的用例：修完必须通过 */
  required: Set<string>;
  /** 修改前每条用例的结果 */
  before: Map<string, { ok: boolean; detail: string }>;
  /** 有争议的用例（id → 理由）：以前标的和这次对话里模型标的，验收不看 */
  disputed: Map<string, string>;
  /** 这次对话里新标的（还原之后要重新标上） */
  newlyDisputed: Map<string, string>;
}

/** 跑验收要看的用例：这个洞的（必须通过）和修改前通过的（不能退步）；有争议的不看 */
async function runCases(ctx: TrainCtx, cs: CaseState, opts: { verbose?: boolean } = {}): Promise<{ ok: boolean; lines: string[] }> {
  let ok = true;
  const lines: string[] = [];
  for (const c of cs.cases) {
    if (cs.disputed.has(c.id)) continue;
    const req = cs.required.has(c.id);
    if (!(req || cs.before.get(c.id)?.ok)) continue;
    const kind = req ? "这个洞的用例" : "以前通过的用例";
    try {
      const r = await checkCase(ctx.app, ctx.goal, c, { fresh: true });
      if (!r.ok) {
        ok = false;
        lines.push(`${kind} ${c.id} 没通过：${r.detail}（期望：${expectText(c)}）`);
      } else if (req || opts.verbose) {
        lines.push(`${kind} ${c.id} 通过：${r.detail}`);
      }
    } catch (err) {
      ok = false;
      lines.push(`${kind} ${c.id} 检查出错：${(err as Error).message}`);
    }
  }
  return { ok, lines };
}

/** 程序验收：类型、加载、dry 不退步、scan 不漏认错认变多、用例通过/不退步 */
async function checkFix(ctx: TrainCtx, base: Baseline, cs: CaseState): Promise<CheckResult> {
  const file = scriptPath(goalScriptDir(ctx.app, ctx.goal));
  try {
    await access(file);
  } catch {
    return { ok: false, report: `还没写 ${relative(ROOT_DIR, file)}` };
  }
  const errors = await typecheckScript(file);
  if (errors.length) return { ok: false, report: `类型检查有错：\n${errors.join("\n")}` };
  try {
    await loadScript(goalScriptDir(ctx.app, ctx.goal), ctx.goal, { fresh: true });
  } catch (err) {
    return { ok: false, report: `脚本加载出错：${(err as Error).message}` };
  }

  const lines: string[] = [];
  let ok = true;
  // 改动范围：一条漏洞只该动它附近的规则。弱一点的模型常把整份脚本重写一遍、顺手改别的规则，退步了也查不出是哪一处
  if (base.script !== null) {
    const now = await readFile(file, "utf8");
    const total = base.script.split("\n").filter((l) => l.trim()).length;
    const limit = Math.max(SCOPE_MIN_LINES, Math.round(total * SCOPE_RATIO));
    const changed = changedLines(base.script, now);
    const have = new Set(await ruleNames(ctx));
    const gone = base.rules.filter((n) => !have.has(n));
    if (changed > limit) {
      ok = false;
      lines.push(`改动范围太大：原脚本 ${total} 行里有 ${changed} 行被改或删了（一条漏洞最多 ${limit} 行）。只改跟这条漏洞有关的规则，别的规则、注释、常量照原样放回去（read_file 看现在的脚本，用 edit_script 改回）`);
    }
    if (gone.length > SCOPE_MAX_GONE_RULES) {
      ok = false;
      lines.push(`原有的规则少了 ${gone.length} 条：${gone.join("、")}。修一条漏洞不该删、改名这么多规则，把它们放回去`);
    }
  }
  if (base.dry) {
    try {
      const r = await dry(ctx.app, ctx.goal, ctx.demos, { fresh: true });
      lines.push(`演示空跑：对上 ${r.matched}/${r.total}（修改前 ${base.dry.matched}/${base.dry.total}）`);
      if (r.matched < base.dry.matched) {
        ok = false;
        lines.push(`退步了：比修改前少对上 ${base.dry.matched - r.matched} 帧`);
      }
    } catch (err) {
      ok = false;
      lines.push(`演示空跑出错：${(err as Error).message}`);
    }
  } else {
    lines.push("没有演示可以空跑（跳过这一项）");
  }

  if (base.badTemplates !== null && ctx.planFile) {
    try {
      const r = await scanExpect(ctx.app, await readPlan(ctx.planFile));
      const bad = r.templates.filter((t) => t.missed.length || t.wrong.length).length + r.unknownTemplates.length;
      lines.push(`模板检查：${bad} 个模板有漏认/错认（修改前 ${base.badTemplates}）`);
      if (bad > base.badTemplates) {
        ok = false;
        lines.push(`模板退步了：有漏认/错认的模板从 ${base.badTemplates} 个变成 ${bad} 个\n${formatScanExpect(r)}`);
      }
    } catch (err) {
      ok = false;
      lines.push(`模板检查出错：${(err as Error).message}`);
    }
  }

  // 这次新截、改过的模板：参数不能明显不合理（把阈值调到 1、region 缩成一小块来"废掉"模板，好让别的检查通过）
  const odd = await templateProblems(ctx.app, (d) => base.templates.get(d.name) !== JSON.stringify(d));
  if (odd.length) {
    ok = false;
    lines.push(`模板参数不合理：\n${odd.join("\n")}`);
  }

  const cr = await runCases(ctx, cs);
  lines.push(...cr.lines);
  ok = ok && cr.ok;

  return { ok, report: lines.join("\n") };
}

/**
 * 清掉这次修复里新截的（only）、没有任何脚本和 plan 用到的模板。
 * 修改前就有的不动：模板是所有目标共用的，"用没用到"又只是看脚本里有没有出现带引号的名字，拼出来的名字认不出。
 */
async function removeUnusedTemplates(app: string, only: (name: string) => boolean): Promise<string[]> {
  const root = autoScriptDir(app);
  const texts: string[] = [];
  for (const d of await readdir(root, { withFileTypes: true }).catch(() => [] as { isDirectory(): boolean; name: string }[])) {
    if (!d.isDirectory()) continue;
    for (const f of ["script.ts", "plan.json"]) {
      const s = await readFile(join(root, d.name, f), "utf8").catch(() => null);
      if (s) texts.push(s);
    }
  }
  const all = texts.join("\n");
  const removed: string[] = [];
  for (const t of await listTemplates(app)) {
    if (!only(t.name)) continue;
    const used = [`"${t.name}"`, `'${t.name}'`, `\`${t.name}\``].some((q) => all.includes(q));
    if (!used) {
      await removeTemplate(app, t.name);
      removed.push(t.name);
    }
  }
  return removed;
}

// ───────────────────────────── 快照 / 还原 ─────────────────────────────

const snapshotRoot = () => join(ROOT_DIR, "temp", "train-snapshots");

/** 改之前存一份 autoscripts/<app>/ 和 hints（temp/ 不提交） */
async function snapshot(app: string): Promise<string> {
  const dir = join(snapshotRoot(), `${app}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  await cp(autoScriptDir(app), join(dir, "autoscripts"), { recursive: true });
  await cp(gameHintsPath(app), join(dir, "hints.md")).catch(() => {});
  return dir;
}

/** 验收退步：整份还原（脚本、模板、plan、hints） */
async function restore(app: string, snap: string): Promise<void> {
  await rm(autoScriptDir(app), { recursive: true, force: true });
  await cp(join(snap, "autoscripts"), autoScriptDir(app), { recursive: true });
  if (await exists(join(snap, "hints.md"))) await cp(join(snap, "hints.md"), gameHintsPath(app));
  else await rm(gameHintsPath(app), { force: true });
}

// ───────────────────────────── 给模型的工具 ─────────────────────────────

/** 帧的写法：「局目录名/NNNN」，只认这一轮跑过的局 */
function framePath(ctx: TrainCtx, ref: string): string {
  // 只看最后两段：模型常写成「demos/<局>/NNNN」或带上更长的路径
  const m = /(?:^|[/\\])([^/\\]+)[/\\](\d{4})(?:\.png)?$/.exec(ref.trim());
  if (!m) throw new Error(`帧要写成「局目录名/NNNN」，比如 ${basename(ctx.runDirs[0] ?? "20261211-120000-1-run")}/0012：${ref}`);
  // 这一轮跑的局，加上 dry 用的演示局
  const dirs = [...ctx.runDirs, ...ctx.demos];
  const dir = dirs.find((d) => basename(d) === m[1]);
  if (!dir) throw new Error(`没有局「${m[1]}」，能看的有：${dirs.map((d) => basename(d)).join("、") || "（没有）"}`);
  return join(dir, `${m[2]}.png`);
}

const jpegImage = async (file: string) => image(await jpeg(file), "image/jpeg");

/** 能量模板的所有帧：这一轮跑的局 + 演示（演示帧按 plan 标上画面名）。一次修洞里不会变，算一次 */
const surveyCache = new WeakMap<TrainCtx, Promise<SurveyFrame[]>>();
function surveyFrames(ctx: TrainCtx): Promise<SurveyFrame[]> {
  let p = surveyCache.get(ctx);
  if (!p) {
    p = (async () => {
      const labels = new Map<string, string>();
      if (ctx.planFile) {
        try {
          const cov = await planCoverage(await readPlan(ctx.planFile));
          for (const [id, screens] of cov.screenOf) labels.set(id, screens.map((x) => x.name).join("/"));
        } catch {
          // plan 坏了：不标画面名
        }
      }
      return (await runFrames([...ctx.runDirs, ...ctx.demos])).map((f) => ({ id: f.id, png: f.png, label: labels.get(f.id) }));
    })();
    surveyCache.set(ctx, p);
  }
  return p;
}

/** 一个模板在这一轮的局和演示的所有帧上认出了哪些（截完、改完参数后自动给模型看，省得一帧一帧 find） */
async function surveyReport(ctx: TrainCtx, name: string): Promise<string> {
  const frames = await surveyFrames(ctx);
  const hits = await surveyTemplate(ctx.app, name, frames);
  const def = (await listTemplates(ctx.app)).find((t) => t.name === name)!;
  return `在这一轮的局和演示的 ${hits.length} 帧上：\n${formatSurvey(hits, def.threshold)}`;
}

const Box = z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]);

const view = (ctx: TrainCtx, cs: CaseState) =>
  tool({
    name: "view",
    description:
      `看图，一次最多 ${MAX_IMAGES} 张：跑局的截图（frames，写成「局目录名/NNNN」，比如 20261211-120000-1-run/0012）、已有的模板（templates）、用例的截图（cases，写用例 id）。` +
      "grid: true 时截图上加坐标网格，读坐标用。box: [x, y, 宽, 高] 只看截图的这一块并放大（对 frames 里每一张都截同一块），" +
      "看清小按钮、读精确坐标用；加 grid 时是标着原截图坐标的细网格。只是看，不会存成模板。",
    input: z.object({
      frames: z.array(z.string()).optional(),
      frame: z.string().optional().describe("只看一帧时也可以写这个"),
      templates: z.array(z.string()).optional().describe("模板名"),
      cases: z.array(z.string()).optional().describe("用例 id：看用例的截图（以前几轮的帧只能这样看）"),
      grid: z.boolean().optional().describe("加坐标网格"),
      box: Box.optional().describe("只看这一块并放大（截图像素）"),
    }),
    run: async ({ frames: many = [], frame, templates = [], cases: caseIds = [], grid: withGrid, box }) => {
      const frames = frame ? [...many, frame] : many;
      if (frames.length + templates.length + caseIds.length > MAX_IMAGES) throw new Error(`一次最多看 ${MAX_IMAGES} 张`);
      if (!frames.length && !templates.length && !caseIds.length) throw new Error('frames、templates、cases 至少给一个，比如 {"frames":["局目录名/0012"],"box":[x,y,宽,高],"grid":true}');
      const out: Awaited<ReturnType<AgentTool["run"]>> = [];
      for (const ref of frames) {
        if (box) {
          const zm = await zoom(framePath(ctx, ref), box, withGrid);
          out.push(text(`帧 ${ref} 的 [${zm.box.join(", ")}]，放大 ${zm.scale.toFixed(1)} 倍${withGrid ? "（网格标的是原截图坐标）" : ""}`), image(await jpeg(zm.png), "image/jpeg"));
          continue;
        }
        const file = withGrid ? await grid(framePath(ctx, ref)) : framePath(ctx, ref);
        out.push(text(`帧 ${ref}${withGrid ? "（加了网格）" : ""}`), await jpegImage(file));
      }
      for (const id of caseIds) {
        const c = cs.cases.find((x) => x.id === id);
        if (!c) throw new Error(`没有用例「${id}」`);
        out.push(text(`用例 ${id}（来自 ${c.source}${c.note ? `，${c.note}` : ""}）：期望${expectText(c)}`), await jpegImage(resolve(goalScriptDir(ctx.app, ctx.goal), c.image)));
      }
      const defs = templates.length ? await listTemplates(ctx.app) : [];
      for (const n of templates) {
        const d = defs.find((t) => t.name === n);
        if (!d) throw new Error(`没有模板「${n}」`);
        const png = await readFile(join(templatesDir(autoScriptDir(ctx.app)), d.file));
        out.push(text(`模板 ${n}（${JSON.stringify({ threshold: d.threshold, region: d.region, click: d.click, source: d.source?.box })}）`), image(png));
      }
      return out;
    },
  });

/** 只能删这次对话里新截的模板：已有的模板别的目标可能在用 */
const removeTemplateTool = (ctx: TrainCtx, existing: Set<string>) =>
  tool({
    name: "remove_template",
    description: "删掉这次对话里新截的模板（截坏了、不用了）。修改前就有的模板不能删",
    input: z.object({ name: z.string() }),
    run: async ({ name }) => {
      if (existing.has(name)) throw new Error(`「${name}」是修改前就有的模板，别的目标可能在用，不能删；不想用就别在脚本里引用它`);
      await removeTemplate(ctx.app, name);
      return `已删除 ${name}`;
    },
  });

const listTemplatesTool = (ctx: TrainCtx) =>
  tool({
    name: "list_templates",
    latestOnly: true,
    description: "列出这款游戏已有的模板（所有目标共用）：名字、阈值、搜索范围、点击位置、说明、从哪截的",
    input: z.object({}),
    run: async () => templateList(ctx.app),
  });

/** 这条漏洞的候选框（诊断成"没有规则 / 被认错"时程序算一次，crop_template 可以只写编号） */
interface CandState {
  /** shown：图已经给模型看过了 */
  set: (CandidateSet & { shown?: boolean }) | null;
}

const candidateNote = (set: CandidateSet) =>
  `## 候选框\n程序在这个洞的帧上算好了几块适合当模板的（画在图上）：每一块在这个洞的 ${set.sameFrames} 帧上都一样、在演示的各个画面的同一位置长得不一样。` +
  `要截模板时挑一个落在固定 UI 上的（标题字、按钮、图标、面板边角），crop_template 写 candidate 编号就行，不用自己读坐标；都不合适再自己写 frame + box。\n${formatCandidates(set)}`;

/** 洞的帧当"该一样的"（几帧不是同一个画面就只用第一帧），演示的帧当"该不一样的" */
async function holeCandidates(ctx: TrainCtx, hole: Hole): Promise<CandidateSet | null> {
  const mine = hole.frames.map((f) => f.png);
  if (!mine.length) return null;
  const skip = new Set(mine);
  const others = (await surveyFrames(ctx)).filter((f) => !skip.has(f.png) && ctx.demos.some((d) => f.png.startsWith(d + sep))).map((f) => ({ png: f.png, label: f.label }));
  let set = await findCandidates(mine, others);
  if (set.candidates.length < 3 && mine.length > 1) set = await findCandidates(mine.slice(0, 1), others);
  return set;
}

const cropTool = (ctx: TrainCtx, cand?: CandState) =>
  tool({
    name: "crop_template",
    description:
      "从这一轮的某一帧上截一块存成模板（同名覆盖）。box 是 [x, y, 宽, 高]（截图像素）。" +
      "region 是搜索范围 [x, y, 宽, 高]：位置固定时设上，又快又不容易错认。click 是点的位置（相对模板左上角），不设就点中心。" +
      "截完程序自动在这一轮所有局和演示的每一帧上量一遍，按差的分布定阈值（一般不用写 threshold），" +
      "返回截下来的图、认出了哪些帧、没认出里最像的几帧：不用再一帧一帧 find。expect 写上别的局里同一个画面的帧，程序保证它们也认得出。",
    input: z.object({
      name: z.string().regex(TEMPLATE_NAME).describe("模板名：小写字母、数字、-"),
      candidate: z.number().int().positive().optional().describe("候选框的编号（diagnose 之后给的编号图）：写它就不用写 frame、box"),
      frame: z.string().optional().describe("局目录名/NNNN"),
      box: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).optional().describe("自己截时写：[x, y, 宽, 高]"),
      clickAt: z.object({ x: z.number().int(), y: z.number().int() }).optional().describe("要点的位置，截图上的绝对坐标（程序换算成 click）；点模板中心就不写"),
      expect: z.array(z.string()).optional().describe("也应该认出的帧（局目录名/NNNN）：同一个画面在别的局、别的时刻的帧"),
      threshold: z.number().min(3).max(60).optional().describe("像素差不超过它算找到；一般不写，由程序定"),
      region: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
      note: z.string().optional().describe("是什么、用在哪个画面"),
    }),
    run: async ({ name, candidate, frame, box, clickAt, expect = [], threshold, region, click, note }) => {
      let src: string;
      if (candidate !== undefined) {
        const meta = cand?.set ? await sharp(cand.set.png).metadata() : null;
        const cb = candidateBox(cand?.set ?? undefined, candidate, { width: meta?.width ?? 750, height: meta?.height ?? 1334 });
        src = cb.png;
        box = cb.box;
        region ??= cb.region;
      } else {
        if (!frame || !box) throw new Error("要写 candidate（候选框编号），或者 frame + box 自己截");
        src = framePath(ctx, frame);
      }
      if (clickAt) click = relClick(box, clickAt);
      const must = new Set([src, ...expect.map((e) => framePath(ctx, e))]);
      // 重截时不沿用上次的阈值：换了一块图，阈值要重新定
      const { png } = await cropTemplate(ctx.app, name, src, box, { threshold: threshold ?? 20, region, click, note });
      const frames = await surveyFrames(ctx);
      const hits = await surveyTemplate(ctx.app, name, frames);
      const mustHits = hits.filter((h, i) => must.has(frames[i].png));
      const lo = Math.max(0, ...mustHits.map((h) => h.diff));
      let used = threshold ?? 20;
      let how: string;
      if (threshold !== undefined) {
        how = `用你给的阈值 ${threshold}。`;
      } else {
        const gap = surveyGap(hits, lo);
        const t = gap ? pickThreshold(gap.lo, gap.hi) : null;
        if (t) {
          used = t;
          if (t !== 20) await setTemplate(ctx.app, name, { threshold: t });
          how = `程序按差的分布把阈值定成 ${t}（认出的帧最大差 ${Math.round(gap!.lo * 10) / 10}，下一个最像的差 ${Number.isFinite(gap!.hi) ? Math.round(gap!.hi * 10) / 10 : "—"}）。下面认出的帧都是这个画面就不用再调；混进了别的画面就换一块重截。`;
        } else {
          used = Math.max(20, Math.ceil(lo));
          if (used !== 20) await setTemplate(ctx.app, name, { threshold: used });
          how = `差的分布没有明显的间隔，阈值先用 ${used}：这一块区分度不够，看下面「没认出里最像的」是不是同一个画面；不是的话最好换一块重截。`;
        }
      }
      const missed = mustHits.filter((h) => h.diff > used);
      return [
        text(`已截模板 ${name}（${box[2]}×${box[3]}）`),
        image(png),
        text(
          `${how}\n在这一轮的局和演示的 ${hits.length} 帧上：\n${formatSurvey(hits, used)}` +
            (missed.length ? `\n✗ expect 里这些帧没认出：${missed.map((h) => `${h.id} 差 ${h.diff}`).join("、")}` : "") +
            `\n新截的模板不用写进 plan；plan 没提到的模板在演示上认出来不算错认。`,
        ),
      ];
    },
  });

const setTemplateTool = (ctx: TrainCtx) =>
  tool({
    name: "set_template",
    description: "改模板的参数，不重截。region、click 传 null 表示去掉",
    input: z.object({
      name: z.string(),
      threshold: z.number().min(3).max(60).optional(),
      region: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).nullable().optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).nullable().optional(),
      note: z.string().optional(),
    }),
    run: async ({ name, ...p }) => `已改：${JSON.stringify(await setTemplate(ctx.app, name, p))}\n${await surveyReport(ctx, name)}`,
  });

const findTool = (ctx: TrainCtx) =>
  tool({
    name: "find",
    description:
      "找模板。给 frame / frames：这几帧上每个模板找到的所有位置和像素差，没找到时给最像的一处。" +
      "不给帧（要给 names）：在这一轮所有局和演示的每一帧上量这几个模板，列出认出了哪些帧、没认出里最像的几帧（看一个模板在哪些画面上会认出、会不会错认，用这个，别一帧一帧找）",
    input: z.object({
      frame: z.string().optional().describe("局目录名/NNNN"),
      frames: z.array(z.string()).optional().describe("一次找几帧"),
      names: z.array(z.string()).optional().describe("只找这些；不写就找全部"),
    }),
    run: async ({ frame, frames = [], names }) => {
      const refs = frame ? [frame, ...frames] : frames;
      if (refs.length) {
        const out: string[] = [];
        for (const ref of refs) out.push(`帧 ${ref}：\n${await findText(ctx.app, framePath(ctx, ref), names)}`);
        return out.join("\n\n");
      }
      if (!names?.length) throw new Error('要给 frame（看这一帧上的模板）或者 names（看这几个模板在所有帧上认出了哪些），比如 {"frame":"局目录名/0012","names":["模板名"]}');
      const out: string[] = [];
      for (const n of names) out.push(`${n}：${await surveyReport(ctx, n)}`);
      return out.join("\n\n");
    },
  });

const addAltTool = (ctx: TrainCtx) =>
  tool({
    name: "add_alt",
    description:
      "给已有的模板加一张图（alts：动画的另一个相位，比如呼吸、闪光的光环）。阈值、搜索范围、点击位置不变，哪张像都算认出。" +
      "从这一轮的某一帧上截：不给 box 就截这个模板在那一帧上最像的一处（和原图一样大）。模板认得慢、动画帧漏认时用它，别放宽阈值。",
    input: z.object({
      name: z.string().describe("已有的模板名"),
      frame: z.string().describe("局目录名/NNNN：模板漏认的那一帧"),
      box: Box.optional().describe("[x, y, 宽, 高]（截图像素）；不给就自动对准"),
    }),
    run: async ({ name, frame, box }) => {
      const r = await addAlt(ctx.app, name, framePath(ctx, frame), box);
      return [text(`已给 ${name} 加 ${r.file}（截 ${frame} 的 [${r.box.join(", ")}]），现在有 ${1 + (r.def.alts?.length ?? 0)} 张图`), image(r.png), text(await surveyReport(ctx, name))];
    },
  });

const readFileTool = (ctx: TrainCtx) =>
  tool({
    name: "read_file",
    description: `读文本文件：autoscripts/${ctx.app}/ 下的文件（不含 png），或者 ${READABLE.join("、")}（脚本引擎，看 API 用）`,
    input: z.object({ path: z.string().describe("相对仓库根的路径") }),
    run: async ({ path }) => {
      const abs = resolve(ROOT_DIR, path);
      const rel = relative(ROOT_DIR, abs);
      const own = autoScriptDir(ctx.app);
      if (!READABLE.includes(rel) && !(abs.startsWith(own + sep) && !rel.endsWith(".png"))) throw new Error(`不能读 ${path}`);
      return readFile(abs, "utf8");
    },
  });

const writeScript = (ctx: TrainCtx) =>
  tool({
    name: "write_script",
    description: "写这个目标的 script.ts（整份覆盖），然后做类型检查、试着加载。返回错误；没有错误就接着用 dry 空跑",
    input: z.object({ content: z.string().describe("script.ts 全文") }),
    run: async ({ content }) => {
      const file = scriptPath(goalScriptDir(ctx.app, ctx.goal));
      await mkdir(goalScriptDir(ctx.app, ctx.goal), { recursive: true });
      await writeFile(file, content.trimEnd() + "\n");
      const errors = await typecheckScript(file);
      if (errors.length) return `已写入，但类型检查有错：\n${errors.join("\n")}`;
      try {
        await loadScript(goalScriptDir(ctx.app, ctx.goal), ctx.goal, { fresh: true });
      } catch (err) {
        return `已写入，类型检查通过，但加载出错：${(err as Error).message}`;
      }
      return "已写入，类型检查、加载都通过。";
    },
  });

const dryTool = (ctx: TrainCtx) =>
  tool({
    name: "dry",
    latestOnly: true,
    description:
      "在人类演示上空跑 script.ts：逐帧看脚本认成什么、打算做什么，和演示里人做的比（有 plan.json 就按它判）。" +
      "train 的要求是不要比修改前退步；返回对不上的帧、每条规则用了几次、对上率",
    input: z.object({ all: z.boolean().optional().describe("true：列出每一帧；默认只列对不上的") }),
    run: async ({ all }) => {
      if (!ctx.demos.length) return "没有演示可以空跑（plan.json 里没有 demos，runs/.../demos/ 下也没有）";
      const r = await dry(ctx.app, ctx.goal, ctx.demos, { fresh: true });
      const frames = r.steps.flatMap((s) => s.frames).filter((f) => all || (f.verdict !== "对上" && f.verdict !== "可选" && f.verdict !== "没有动作"));
      return `${frames.map(formatFrame).join("\n")}\n\n${formatDry(r)}`.trim();
    },
  });

const scanTool = (ctx: TrainCtx) =>
  tool({
    name: "scan_templates",
    latestOnly: true,
    description: "按 plan.json 检查模板：每个模板应该在哪些帧认出、哪些帧不该认出，列出漏认、错认和阈值能取的范围",
    input: z.object({}),
    run: async () => {
      if (!ctx.planFile) return "这个目标没有 plan.json（不是 author 写的），不做按 plan 的模板检查；可以用 find 在看过的帧上检查";
      return formatScanExpect(await scanExpect(ctx.app, await readPlan(ctx.planFile)));
    },
  });

const addHint = (ctx: TrainCtx) =>
  tool({
    name: "add_hint",
    description: `把这次发现的游戏规律写进 games/${ctx.app}.hints.md 的「## ${ctx.goal}」小节，一条一行。只写这款游戏特有的、确定的东西`,
    input: z.object({ text: z.string().min(4).describe("一条提示，一句话") }),
    run: async ({ text }) => appendHint(ctx.app, ctx.goal, text),
  });

/** 在 hints.md 的「## <goal>」小节末尾加一条「- 」提示；没有这个小节就新建 */
export async function appendHint(app: string, goal: string, text: string): Promise<string> {
  const file = gameHintsPath(app);
  const line = `- ${text.replace(/\s*\n\s*/g, " ").trim()}`;
  let src = await readFile(file, "utf8").catch(() => `# ${app} 的提示\n`);
  const head = new RegExp(`^##\\s+${goal}\\s*$`, "m").exec(src);
  if (head) {
    const bodyStart = src.indexOf("\n", head.index) + 1;
    const rest = src.slice(bodyStart);
    const next = /^##\s+/m.exec(rest);
    const at = next ? bodyStart + next.index : src.length;
    const before = src.slice(0, at).replace(/\s+$/, "");
    const after = src.slice(at).replace(/^\s+/, "");
    src = `${before}\n${line}\n${after ? `\n${after}` : ""}`;
  } else {
    src = `${src.replace(/\s+$/, "")}\n\n## ${goal}\n\n${line}\n`;
  }
  await writeFile(file, src);
  return `已写进 games/${app}.hints.md 的「## ${goal}」：${line}`;
}

const checkCasesTool = (ctx: TrainCtx, cs: CaseState) =>
  tool({
    name: "check_cases",
    latestOnly: true,
    description:
      "用现在的脚本和模板跑用例：每条用例是一张截图 + 期望（点在哪个区域里 / 等着）。跑这个洞的用例（验收要求通过）和修改前通过的用例（不能退步）。改完脚本或模板后用它确认，不用等程序验收",
    input: z.object({}),
    run: async () => {
      const r = await runCases(ctx, cs, { verbose: true });
      return `${r.lines.join("\n") || "没有要看的用例"}\n\n${r.ok ? "用例都通过" : "有用例没通过"}`;
    },
  });

const disputeCaseTool = (ctx: TrainCtx, cs: CaseState, log: (line: string) => void) =>
  tool({
    name: "dispute_case",
    description:
      "这个洞的某条用例期望不对时用：用例的期望来自 AI 当时的操作，AI 也会点错（点了不相干的按钮、画面变了但没往前走）。" +
      "标了之后验收不再看这条，留给人确认。只能标这个洞的用例，而且要先看过那一帧和它后面一帧、确认 AI 的操作确实不对；" +
      "只是脚本现在点的位置和期望不一样、但 AI 那样点也对，不算",
    input: z.object({ id: z.string().describe("用例 id"), reason: z.string().min(10).describe("为什么期望不对：AI 点了什么、之后画面怎样、正确的操作是什么") }),
    run: async ({ id, reason }) => {
      if (!cs.required.has(id)) throw new Error(`「${id}」不是这个洞的用例，不能标。这个洞的用例：${[...cs.required].join("、") || "（没有）"}`);
      if (!(await disputeCase(ctx.app, ctx.goal, id, reason))) throw new Error(`没有用例「${id}」`);
      cs.disputed.set(id, reason);
      cs.newlyDisputed.set(id, reason);
      log(`【用例】模型认为 ${id} 的期望不对，已标成有争议，等人确认：${reason}`);
      return `已把 ${id} 标成有争议，验收不再看它。脚本仍然要接住这个画面：按你认为正确的操作写规则`;
    },
  });

export function fixTools(ctx: TrainCtx, existing: Set<string>, cs: CaseState, log: (line: string) => void, hasScript = true, cand?: CandState): AgentTool[] {
  // 已有脚本时只给 edit_script（局部改）：整份重写又贵又容易顺手改坏别的规则
  return [checkCasesTool(ctx, cs), disputeCaseTool(ctx, cs, log), view(ctx, cs), listTemplatesTool(ctx), cropTool(ctx, cand), setTemplateTool(ctx), removeTemplateTool(ctx, existing), addAltTool(ctx), findTool(ctx), readFileTool(ctx), hasScript ? editScriptTool(ctx) : writeScript(ctx), dryTool(ctx), scanTool(ctx), addHint(ctx)];
}

/** 每类原因都给的工具 */
const CORE_TOOLS = ["view", "read_file", "edit_script", "write_script", "dry", "check_cases", "add_hint"];
/** 一次对话里最多诊断几次（换类别） */
const MAX_DIAGNOSES = 3;

/**
 * 先诊断再动手：一开始只给 diagnose 和 view，模型说出原因是哪一类之后，才按类别给修它要用的那几个工具和步骤。
 * 十几个工具一起给，弱一点的模型容易走岔（一个"缺规则"的洞去调了十几次别的模板的阈值）；先定类别，路就窄了。
 */
function gatedTools(
  all: AgentTool[],
  log: (line: string) => void,
  candidates?: () => Promise<(CandidateSet & { shown?: boolean }) | null>,
): { tools: () => AgentTool[]; cause: () => Cause | null } {
  const state = { cause: null as Cause | null, times: 0 };
  const allowed = (c: Cause) => {
    const extra = CAUSE_TOOLS[c];
    return extra === "all" ? all : all.filter((t) => CORE_TOOLS.includes(t.name) || extra.includes(t.name));
  };
  const diagnose = tool({
    name: "diagnose",
    description:
      "写下对这条漏洞的诊断。调用之后程序按 cause 给你修它要用的工具和步骤。cause：\n" + CAUSES.map((c) => `- ${c}：${CAUSE_TEXT[c]}`).join("\n"),
    input: z.object({
      screen: z.string().min(2).describe("这是什么画面（一句话）"),
      cause: z.enum(CAUSES),
      rule: z.string().optional().describe("涉及的规则名：本该接住的、或者认错接走的那条；没有就不写"),
      why: z.string().min(10).describe("依据：帧的脚本判断里哪个模板差多少、哪条规则为什么没成立、前后帧发生了什么"),
      plan: z.string().min(10).describe("打算怎么改：截什么模板、加或改哪条规则、放在哪条前面"),
    }),
    run: async ({ screen, cause, rule, plan }) => {
      state.times += 1;
      state.cause = cause;
      log(`【诊断】${screen}：${CAUSE_TEXT[cause]}${rule ? `（规则「${rule}」）` : ""}；打算：${plan}`);
      const head =
        `诊断记下了：${CAUSE_TEXT[cause]}。\n\n## 这一类怎么修\n${CAUSE_STEPS[cause]}\n\n` +
        `现在能用的工具：${allowed(cause).map((t) => t.name).join("、")}` +
        (state.times < MAX_DIAGNOSES ? "。做到一半发现原因不是这一类，再 diagnose 一次换类别" : "。不能再换类别了");
      // 要截模板的两类：提醒有候选框（交给 AI 的洞第一条消息里已经给过图，别的洞这里才给）
      const set = cause === "no-rule" || cause === "misread" ? await candidates?.().catch(() => null) : null;
      if (!set?.candidates.length) return head;
      if (set.shown) return `${head}\n\n截模板时先看第一条消息里的候选框（编号图）：有合适的，crop_template 写 candidate 编号就行，不用自己读坐标。`;
      set.shown = true;
      return [text(`${head}\n\n${candidateNote(set)}`), image(await jpeg(set.image), "image/jpeg")];
    },
  });
  const view = all.filter((t) => t.name === "view");
  return {
    tools: () => (state.cause ? [...(state.times < MAX_DIAGNOSES ? [diagnose] : []), ...allowed(state.cause)] : [diagnose, ...view]),
    cause: () => state.cause,
  };
}

// ───────────── 给模型的上下文：这一帧的模板差、规则判断、前后帧 ─────────────

const pct = (d: unknown) => (typeof d === "number" ? `${(d * 100).toFixed(1)}%` : "?");

interface TemplateDiff {
  name: string;
  diff: number;
  threshold: number;
  matched: boolean;
}

/** 这一帧上每个模板最接近的一处（不受阈值限制），以及阈值内认没认出 */
async function probeTemplates(ctx: TrainCtx, png: string): Promise<TemplateDiff[]> {
  const t = await Templates.load(templatesDir(autoScriptDir(ctx.app)));
  const img = await t.image(await sharp(await readFile(png)).png().toBuffer());
  try {
    return t.names.map((name) => {
      const best = t.search(img, name, { threshold: Infinity })[0];
      const threshold = t.def(name).threshold;
      return { name, diff: best?.diff ?? Infinity, threshold, matched: !!best && best.diff <= threshold };
    });
  } finally {
    img.delete();
  }
}

async function frameJson(png: string): Promise<Record<string, any> | null> {
  try {
    return JSON.parse(await readFile(png.replace(/\.png$/, ".json"), "utf8"));
  } catch {
    return null;
  }
}

interface RuleLike {
  name: string;
  see?: string | string[] | ((v: unknown) => unknown);
  when?: (s: object) => boolean;
}

/** 按这一帧的模板差，逐条说规则为什么没成立；when 依赖脚本状态，只能标出来 */
async function ruleProbe(ctx: TrainCtx, goalStep: string, diffs: TemplateDiff[], fired?: string, recorded?: object | null): Promise<string> {
  const scripts = await loadScript(goalScriptDir(ctx.app, ctx.goal), ctx.goal, { fresh: true }).catch(() => null);
  const fn = scripts?.get(goalStep) ?? [...(scripts?.values() ?? [])][0];
  const def = fn as unknown as { rules?: RuleLike[]; state?: object } | undefined;
  const rules = def?.rules;
  if (!rules?.length) return "（这一步不是规则表脚本，不逐条检查）";
  const map = new Map(diffs.map((d) => [d.name, d]));
  // 帧里记了当时的脚本状态：盖在现在脚本的初始状态上，when 就能算出来
  const state = recorded && def?.state ? seededState(def.state, recorded) : null;
  const whenText = (r: RuleLike): string => {
    if (!r.when) return "";
    if (!state) return "；有 when 状态条件（这一帧没记当时的脚本状态，无法还原是否满足）";
    try {
      return r.when(state) ? "；when 状态条件满足" : "；when 状态条件不满足（按当时的状态，这条规则不会用）";
    } catch (err) {
      return `；when 状态条件算不出来（${(err as Error).message}）`;
    }
  };
  const head = state ? `当时的脚本状态：${JSON.stringify(recorded)}\n` : "";
  return head + rules
    .map((r, i) => {
      const when = whenText(r);
      if (!r.see) return `${i + 1}. ${r.name}：没有 see，只看 when${when}`;
      if (typeof r.see === "function") return `${i + 1}. ${r.name}：自定义 see（脚本代码，无法从录像还原）${when}`;
      const names = Array.isArray(r.see) ? r.see : [r.see];
      const parts = names.map((n) => {
        const d = map.get(n);
        return d
          ? `${n} 差 ${Number.isFinite(d.diff) ? d.diff.toFixed(1) : "没找到"}（阈值 ${d.threshold}，${d.matched ? "认出" : "没认出"}）`
          : `${n}（没有这个模板）`;
      });
      const hit = names.some((n) => map.get(n)?.matched);
      const mark = fired === r.name ? " ← 这一帧就是它点的" : hit ? "（模板能认出，但没被选中）" : "";
      return `${i + 1}. ${r.name}：${parts.join("；")}${when}${mark}`;
    })
    .join("\n");
}

/** 一帧的诊断：谁做的、模板差、规则为什么没接住 */
export async function frameContext(ctx: TrainCtx, f: Hole["frames"][number], fired?: string): Promise<string> {
  const j = await frameJson(f.png);
  const diffs = await probeTemplates(ctx, f.png).catch(() => [] as TemplateDiff[]);
  const a = j?.decision?.step?.action;
  const actual =
    j?.auto === "script"
      ? `脚本按规则「${j.script?.rule ?? j.script?.label ?? "?"}」点了 ${j.record?.action ?? j.action?.type ?? "一下"}，画面变化 ${pct(j.diff)}；${j.result ?? ""}`
      : a
        ? `AI ${a.type}「${a.target ?? ""}」${typeof a.x === "number" ? `（${a.x}, ${a.y}）` : ""}${a.reason ? `，理由：${a.reason}` : ""}；画面变化 ${pct(j.diff)}；${j.result ?? ""}`
        : "（没有这一帧的记录）";
  const templateLines =
    diffs.map((d) => `- ${d.name}: 差 ${Number.isFinite(d.diff) ? d.diff.toFixed(1) : "没找到"}（阈值 ${d.threshold}，${d.matched ? "认出" : "没认出"}）`).join("\n") || "-（没有模板）";
  return [
    `### 帧 ${f.ref}（${j?.auto === "script" ? "脚本" : a ? "交给 AI" : "?"}）`,
    `发生了什么：${actual}`,
    `模板差（这一帧）：`,
    templateLines,
    `规则为什么没接住：`,
    await ruleProbe(ctx, j?.goalStep ?? ctx.goal, diffs, fired, j?.scriptState ?? j?.script?.state ?? null),
  ].join("\n");
}

/** 同一局的上一帧 / 下一帧（不存在返回 null） */
async function neighbor(png: string, delta: number): Promise<string | null> {
  const n = Number(basename(png, ".png")) + delta;
  if (!Number.isFinite(n) || n < 0) return null;
  const p = join(dirname(png), `${String(n).padStart(4, "0")}.png`);
  return (await exists(p)) ? p : null;
}

// ───────────────────────────── 修一条漏洞 ─────────────────────────────

export interface FixOptions {
  ctx: TrainCtx;
  hole: Hole;
  llm: Llm;
  config: Config;
  /** 会话记录写到这 */
  transcript: string;
  maxTurns: number;
  maxCostUsd: number;
  log?: (line: string) => void;
  /** 之前修这个洞没通过的几次：改了什么、验收怎么说的 */
  previous?: string[];
}

export interface FixOutcome {
  result: RunResult;
  check: CheckResult;
  /** 验收没通过，修改已经还原 */
  restored: boolean;
  /** 脚本/模板/hints 真的改了（没改动的不算修好） */
  changed: boolean;
  /** 这次模型标成有争议的用例 id（等人确认） */
  disputed: string[];
}

/** 第一条消息里最多列几条用例 */
const MAX_CASES_SHOWN = 8;
/** 程序自动加 alts 最多几张 */
const MAX_AUTO_ALTS = 3;

/**
 * 认得慢的洞先由程序修：从漏认的帧里按差从小到大挑，已经认得出的跳过，截最像的一处加成 alts。
 * 返回加了哪些（没加返回空数组）；验收由调用方做。
 */
async function autoAlts(ctx: TrainCtx, hole: Hole): Promise<string[]> {
  const s = hole.slow;
  if (!s) return [];
  const added: string[] = [];
  for (const m of [...s.misses].sort((a, b) => a.diff - b.diff)) {
    if (added.length >= MAX_AUTO_ALTS) break;
    const t = await Templates.load(templatesDir(autoScriptDir(ctx.app)));
    if (!t.has(s.template)) break;
    const img = await t.image(await readFile(m.png));
    let now: number;
    try {
      now = t.search(img, s.template, { threshold: Infinity })[0]?.diff ?? Infinity;
    } finally {
      img.delete();
    }
    if (now <= t.def(s.template).threshold) continue; // 前面加的那张已经认得出这一帧
    const r = await addAlt(ctx.app, s.template, m.png);
    added.push(`${m.ref}（差 ${m.diff}）→ ${r.file}`);
  }
  return added;
}

export async function fixHole(o: FixOptions): Promise<FixOutcome> {
  const { ctx, hole } = o;
  const base = await baseline(ctx);
  const snap = await snapshot(ctx.app);
  /** 这次对话里模型标成有争议的用例（id → 理由）：cases.json 跟着快照一起还原，还原后要重新标上，不然下一轮又拿它验收 */
  const newlyDisputed = new Map<string, string>();
  /** 中途验收通过的那一版（检查点） */
  const best = { dir: null as string | null, report: "", told: false };
  const redispute = async () => {
    for (const [id, reason] of newlyDisputed) await disputeCase(ctx.app, ctx.goal, id, reason);
  };
  try {
    const script = await readFile(scriptPath(goalScriptDir(ctx.app, ctx.goal)), "utf8").catch(() => "（还没有 script.ts）");
    const planMd = await readFile(join(goalScriptDir(ctx.app, ctx.goal), "plan.md"), "utf8").catch(() => null);
    const before = await listTemplates(ctx.app);
    const templates = before.map((t) => t.name);
    const templatesText = await templateList(ctx.app);
    const templatesBefore = JSON.stringify(before);
    const hintsBefore = await readFile(gameHintsPath(ctx.app), "utf8").catch(() => "");

    // 用例：这个洞的用例必须通过；修改前通过的用例不能退步。
    // 修改前先跑一遍，知道哪些本来就过（这个洞的用例通常是不过的）。
    const cases = await readCases(ctx.app, ctx.goal).catch(() => [] as Case[]);
    // 有争议的用例（模型认为 AI 当时点错了，等人确认）不看。
    const cs: CaseState = {
      cases,
      required: new Set(cases.filter((c) => !c.disputed && (hole.frames.some((f) => f.ref === c.source) || (hole.rule && c.rule === hole.rule))).map((c) => c.id)),
      before: new Map(),
      disputed: new Map(cases.flatMap((c) => (c.disputed ? [[c.id, c.disputed.reason] as const] : []))),
      newlyDisputed,
    };
    for (const c of cases) {
      if (c.disputed) continue;
      try {
        const r = await checkCase(ctx.app, ctx.goal, c, { fresh: true });
        cs.before.set(c.id, { ok: r.ok, detail: r.detail });
      } catch (err) {
        cs.before.set(c.id, { ok: false, detail: `检查出错：${(err as Error).message}` });
      }
    }
    const log = o.log ?? console.log;
    const requiredCases = cases.filter((c) => cs.required.has(c.id));
    const caseNote = requiredCases.length
      ? `## 这个洞的用例（验收要求都通过）\n` +
        `每条用例是一张截图 + 期望：用现在的脚本单独跑这一帧，脚本要做出期望的动作。期望来自 AI 当时的操作。\n` +
        requiredCases
          .slice(0, MAX_CASES_SHOWN)
          .map((c) => `- ${c.id}（帧 ${c.source}${c.note ? `，${c.note}` : ""}）：期望${expectText(c)}；现在：${cs.before.get(c.id)?.detail ?? "?"}`)
          .join("\n") +
        (requiredCases.length > MAX_CASES_SHOWN ? `\n- ……还有 ${requiredCases.length - MAX_CASES_SHOWN} 条，用 check_cases 看` : "") +
        `\n改完用 check_cases 确认。看过截图确认 AI 当时点错了（期望不对）才用 dispute_case。\n` +
        (requiredCases.some((c) => cs.before.get(c.id)?.ok)
          ? `注意：上面「现在」已经通过的用例，说明单独看这一帧脚本的动作是对的，可真跑时还是出了这个洞。` +
            `问题不在认不认得出，多半在时序（动画没放完就点、等得不够或太久）、点的具体位置（期望区域是放宽过的）、` +
            `或者前面别的规则先动了手：看交给 AI 的原因和前后帧，别只盯着让用例通过。\n`
          : "") +
        `\n`
      : "";

    // 认得慢：先让程序加 alts，验收通过就不用模型；没通过还原，把结果告诉模型
    let autoNote = "";
    if (hole.slow) {
      const added = await autoAlts(ctx, hole).catch((err) => {
        log(`【自动】加 alts 出错：${(err as Error).message}`);
        return [] as string[];
      });
      if (added.length) {
        log(`【自动】给模板 ${hole.slow.template} 加 alts：${added.join("、")}`);
        const check = await checkFix(ctx, base, cs);
        log(`【检查】${check.ok ? "通过" : "没通过"}\n${check.report.replace(/^/gm, "    ")}`);
        if (check.ok) {
          const result: RunResult = { ok: true, reason: "程序自动加 alts，验收通过", turns: 0, usage: emptyUsage(), finalText: `给 ${hole.slow.template} 加了 alts：${added.join("、")}`, check };
          return { result, check, restored: false, changed: true, disputed: [] };
        }
        await restore(ctx.app, snap);
        autoNote = `程序先试过自动给 ${hole.slow.template} 加 alts（${added.join("、")}），验收没通过，已经还原：\n${check.report}`;
      }
    }

    // 一直没改动就提前停（还没动手时 12 轮，改过之后 6 轮），避免模型一直看/查不做事
    const fingerprint = async () =>
      (
        await Promise.all([
          readFile(scriptPath(goalScriptDir(ctx.app, ctx.goal)), "utf8").catch(() => ""),
          readFile(join(templatesDir(autoScriptDir(ctx.app)), "templates.json"), "utf8").catch(() => ""),
          readFile(gameHintsPath(ctx.app), "utf8").catch(() => ""),
        ])
      ).join("\n");
    let lastFingerprint = await fingerprint();
    let lastChangedTurn = 0;

    // 检查点：这个洞的用例修改前有没通过的时，文件每变一次程序就悄悄验收一次。
    // 通过了就存一份，并告诉模型可以收尾（弱一点的模型常常修好了还接着细调，调坏了或者轮数用完，前面的全白做）；
    // 最后验收没过时退回这一份，而不是整份还原。
    const canCheckpoint = [...cs.required].some((id) => !cs.before.get(id)?.ok);
    let checkedFingerprint = lastFingerprint;
    const checkpoint = async (): Promise<string | null> => {
      if (!canCheckpoint) return null;
      const fp = await fingerprint();
      if (fp === checkedFingerprint) return null;
      checkedFingerprint = fp;
      const c = await checkFix(ctx, base, cs).catch(() => null);
      if (!c?.ok) return null;
      if (best.dir) await rm(best.dir, { recursive: true, force: true });
      best.dir = await snapshot(ctx.app);
      best.report = c.report;
      log(`【检查点】现在的改动验收通过，存了一份`);
      // 只提醒一次：之后再变（比如补一条 hint）照样存，但不重复说
      if (best.told) return null;
      best.told = true;
      return `现在的改动程序验收已经通过，这条漏洞算修好了：\n${c.report}\n没有必须再改的就用一两句话说明改了什么并结束，别接着细调（临时截的模板程序会清掉）。`;
    };

    const cand: CandState = { set: null };
    const diagnostics: string[] = [];
    for (const f of hole.frames) {
      const fired = /按规则「(.+?)」/.exec(f.why ?? "")?.[1];
      diagnostics.push(await frameContext(ctx, f, fired));
    }

    const prompt: BetaContentBlockParam[] = [
      text(
        `这一轮跑出来的漏洞：\n\n${formatHole(hole, 0)}\n\n` +
          `## 这类漏洞常见的原因\n${PLAYBOOK[hole.kind]}\n\n` +
          (autoNote ? `## 程序已经试过的\n${autoNote}\n\n` : "") +
          (o.previous?.length ? `## 之前修这个洞没通过（别再走同一条路）\n${o.previous.map((p, i) => `第 ${i + 1} 次：${p}`).join("\n\n")}\n\n` : "") +
          caseNote +
          `## 帧的脚本判断\n\n${diagnostics.join("\n\n") || "（这一条没有帧）"}\n\n` +
          `## 现在的脚本 autoscripts/${ctx.app}/${ctx.goal}/script.ts\n\`\`\`ts\n${script}\n\`\`\`\n` +
          (planMd ? `\n## plan.md\n${planMd}\n` : "") +
          `\n## 已有的模板（autoscripts/${ctx.app}/templates/，list_templates 的结果，不用再查）\n${templatesText}\n\n` +
          `请修这一条漏洞：先调用 diagnose 写下诊断。需要看别的帧用 view（写法「局目录名/NNNN」，也可以看 plan 里的演示帧）。`,
      ),
    ];
    const primary = hole.frames[0];
    if (primary) {
      const [runName, frameName] = primary.ref.split("/");
      const n = Number(frameName);
      const pad = (x: number) => String(x).padStart(4, "0");
      const prev = await neighbor(primary.png, -1);
      const next = await neighbor(primary.png, 1);
      if (prev) {
        prompt.push(text(`前一帧 ${runName}/${pad(n - 1)}（上一个动作前）`));
        prompt.push(await jpegImage(prev));
      }
      prompt.push(text(`这一帧 ${primary.ref}（AI/脚本动手那一刻）${primary.ai ? `\nAI 当时的动作：${primary.ai}` : ""}`));
      prompt.push(await jpegImage(primary.mark ?? primary.png));
      if (next) {
        prompt.push(text(`动手后一帧 ${runName}/${pad(n + 1)}（下一步动作前）`));
        prompt.push(await jpegImage(next));
      }
    }

    // 交给 AI 的洞多半要截模板：候选框开头就给，模型定方案时就能用上（诊断之后才给，它已经想好自己截哪了）
    if (hole.kind === "ai") {
      cand.set = await holeCandidates(ctx, hole).catch(() => null);
      if (cand.set?.candidates.length) {
        cand.set.shown = true;
        prompt.push(text(candidateNote(cand.set)), image(await jpeg(cand.set.image), "image/jpeg"));
      }
    }

    const result = await runAgent({
      llm: o.llm,
      system: await fixPrompt(o.config),
      prompt,
      tools: gatedTools(fixTools(ctx, new Set(templates), cs, log, base.script !== null, cand), log, async () => (cand.set ??= await holeCandidates(ctx, hole))).tools,
      maxTurns: o.maxTurns,
      maxCostUsd: o.maxCostUsd,
      transcript: o.transcript,
      check: () => checkFix(ctx, base, cs),
      stopReason: async (turn) => {
        const fp = await fingerprint();
        if (fp !== lastFingerprint) {
          lastFingerprint = fp;
          lastChangedTurn = turn;
          return null;
        }
        // 动手前要先看图、查原因，给 12 轮；改过之后连续 6 轮没再改就停
        const limit = lastChangedTurn === 0 ? 12 : 6;
        return turn - lastChangedTurn >= limit ? `连续 ${limit} 轮没有改动脚本/模板，提前停下` : null;
      },
      note: checkpoint,
      maxChecks: 2,
      log: o.log,
    });

    // 只有最后一次验收通过才直接用它（之后模型没再改）。其余情况——到了轮数/花费上限、连续几轮没改动、
    // 验收没过后模型又接着改——result.check 没有或者是旧的，按现在的文件再验一次
    let check = result.check?.ok ? result.check : await checkFix(ctx, base, cs);
    if (!check.ok && best.dir) {
      // 最后的文件没过验收，但中途有一版过了：退回那一版
      await restore(ctx.app, best.dir);
      await redispute();
      const again = await checkFix(ctx, base, cs);
      log(`【检查点】最后的改动验收没过，退回中途通过的那一版：${again.ok ? "验收通过" : "这一版现在也不过，整份还原"}`);
      if (again.ok) check = { ok: true, report: `（最后的改动没过验收，用的是中途通过的那一版）\n${again.report || best.report}` };
    }
    const restored = !check.ok;
    if (restored) {
      await restore(ctx.app, snap);
      await redispute();
    } else {
      // 清掉这次新截、最后没用上的模板（包括为了看画面顺手截的 tmp-*）；修改前就有的一个都不动。
      // 清之前留一份模板目录：清完要再验一次，验不过（名字是脚本里拼出来的，没认出在用）就放回去
      const old = new Set(before.map((t) => t.name));
      const tdir = templatesDir(autoScriptDir(ctx.app));
      const keep = join(snap, "templates-before-cleanup");
      await cp(tdir, keep, { recursive: true });
      const removed: string[] = [];
      for (const t of await listTemplates(ctx.app)) {
        if (old.has(t.name) || !/^tmp[-_]/i.test(t.name)) continue;
        await removeTemplate(ctx.app, t.name);
        removed.push(t.name);
      }
      removed.push(...(await removeUnusedTemplates(ctx.app, (n) => !old.has(n)).catch(() => [] as string[])));
      if (removed.length) {
        const again = await checkFix(ctx, base, cs);
        if (again.ok) log(`【模板】清掉这次新截、没用到的：${removed.join("、")}`);
        else {
          await rm(tdir, { recursive: true, force: true });
          await cp(keep, tdir, { recursive: true });
          log(`【模板】清掉 ${removed.join("、")} 之后验收不过，已经放回去`);
        }
      }
    }
    const scriptAfter = await readFile(scriptPath(goalScriptDir(ctx.app, ctx.goal)), "utf8").catch(() => "");
    const templatesAfter = JSON.stringify(await listTemplates(ctx.app));
    const hintsAfter = await readFile(gameHintsPath(ctx.app), "utf8").catch(() => "");
    const changed = !restored && (scriptAfter !== script || templatesAfter !== templatesBefore || hintsAfter !== hintsBefore);
    return { result, check, restored, changed, disputed: [...newlyDisputed.keys()] };
  } catch (err) {
    // 模型调用失败、进程出错：改了什么都不留（标的争议用例除外）
    await restore(ctx.app, snap);
    await redispute().catch(() => {});
    throw err;
  } finally {
    await rm(snap, { recursive: true, force: true });
    if (best.dir) await rm(best.dir, { recursive: true, force: true });
  }
}
