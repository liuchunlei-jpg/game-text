/**
 * author 给模型用的工具：都是我们自己写的函数，没有 shell，读写只落在录像目录（整理出的材料）、autoscripts/<app>/ 里。
 * 三段各给一组（见 author.ts）：读局 plan、截模板 templates、写规则 rules。
 */
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { z } from "zod";
import { image, text, tool, type AgentTool } from "../llm/loop.js";
import { autoScriptDir, goalScriptDir, ROOT_DIR } from "../paths.js";
import { dry, formatDry, formatFrame, formatScanExpect, planCoverage, PlanSchema, readPlan, scanExpect, type Plan } from "../script/check.js";
import { cropTemplate, findText, formatSurvey, frameRanges, listTemplates, pickThreshold, removeTemplate, setTemplate, surveyTemplate, TEMPLATE_NAME } from "../script/edit.js";
import { scriptPath } from "../script/load.js";
import { templatesDir } from "../script/templates.js";
import { grid, zoom } from "./prepare.js";
import type { CandidateSet } from "../script/candidates.js";

export interface AuthorCtx {
  app: string;
  goal: string;
  /** 依据的局（绝对路径） */
  demoDir: string;
}

/** 截模板按画面拆开、几个对话同时做时（split.ts）：这个对话负责哪个画面、每个模板是哪个画面的对话截的（共用） */
export interface ScreenScope {
  screen: string;
  owned: Map<string, string>;
  /** 程序给这个画面算的候选框（第一条消息里的编号图）：crop_template 可以只写编号 */
  candidates?: CandidateSet;
}

/** 候选框周围留这么宽当搜索范围（位置固定的东西，真跑时最多偏几个像素） */
export const CANDIDATE_PAD = 30;

/** 候选框 → 截哪一帧的哪一块；这个画面有好几帧都一样时顺手给搜索范围 */
export function candidateBox(set: CandidateSet | undefined, n: number, size: { width: number; height: number }): { png: string; box: [number, number, number, number]; region?: [number, number, number, number] } {
  const c = set?.candidates.find((x) => x.n === n);
  if (!set || !c) throw new Error(`没有候选框 ${n}${set?.candidates.length ? `，有 1～${set.candidates.length}` : "（这次没有候选框，用 frame + box 截）"}`);
  const [x, y, w, h] = c.box;
  const x0 = Math.max(0, x - CANDIDATE_PAD);
  const y0 = Math.max(0, y - CANDIDATE_PAD);
  const region: [number, number, number, number] = [x0, y0, Math.min(size.width, x + w + CANDIDATE_PAD) - x0, Math.min(size.height, y + h + CANDIDATE_PAD) - y0];
  return { png: set.png, box: c.box, ...(set.sameFrames >= 2 ? { region } : {}) };
}

/** clickAt（截图上的绝对坐标）→ click（相对模板左上角）：模型自己减容易减错 */
export const relClick = (box: [number, number, number, number], at: { x: number; y: number }) => ({ x: Math.round(at.x - box[0]), y: Math.round(at.y - box[1]) });

export const planPath = (c: AuthorCtx) => join(goalScriptDir(c.app, c.goal), "plan.json");
export const planMdPath = (c: AuthorCtx) => join(goalScriptDir(c.app, c.goal), "plan.md");

/** 一次最多看几张图 */
const MAX_IMAGES = 8;
/** 给模型的图用 JPEG：PNG 截图一张上 MB，每轮都要重发整段对话，太大 */
const jpeg = (input: Buffer | string) => sharp(input).jpeg({ quality: 82 }).toBuffer();

export const frameFile = (c: AuthorCtx, n: number) => join(c.demoDir, `${String(n).padStart(4, "0")}.png`);
const FrameNo = z.number().int().positive().describe("演示的帧号（timeline.md 第一列）");
const Box = z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]);

// ───────────── 看图（三段都有） ─────────────

const view = (c: AuthorCtx) =>
  tool({
    name: "view",
    description:
      `看图，一次最多 ${MAX_IMAGES} 张：演示的原图（frames）、缩略图拼图（sheets，每张 12 帧）、已经截好的模板（templates）。` +
      "grid: true 时原图上加坐标网格（每 100 像素一条线，标着数），读坐标用。坐标都是截图像素。" +
      "box: [x, y, 宽, 高] 只看 frames 里每一帧的这一块并放大（加 grid 是标着原截图坐标的细网格）：截模板前用它把框的边读准，" +
      "比较几帧上同一块有没有变也用它。只是看，别为了看图去截模板。",
    input: z.object({
      frames: z.array(FrameNo).optional(),
      frame: FrameNo.optional().describe("只看一帧时也可以写这个"),
      box: Box.optional().describe("只看这一块并放大（截图像素）"),
      sheets: z.array(z.number().int().positive()).optional().describe("拼图编号（sheet-01 是 1）"),
      templates: z.array(z.string()).optional().describe("模板名"),
      grid: z.boolean().optional().describe("原图上加坐标网格"),
    }),
    run: async ({ frames: many = [], frame, box, sheets = [], templates = [], grid: withGrid }) => {
      const frames = frame ? [...many, frame] : many;
      if (frames.length + sheets.length + templates.length > MAX_IMAGES) throw new Error(`一次最多看 ${MAX_IMAGES} 张`);
      if (!frames.length && !sheets.length && !templates.length) throw new Error('frames、sheets、templates 至少给一个，比如 {"frames":[12],"box":[x,y,宽,高],"grid":true}');
      const out: Awaited<ReturnType<AgentTool["run"]>> = [];
      for (const s of sheets) {
        out.push(text(`拼图 ${s}`), image(await jpeg(join(c.demoDir, "author", `sheet-${String(s).padStart(2, "0")}.png`)), "image/jpeg"));
      }
      for (const f of frames) {
        if (box) {
          const zm = await zoom(frameFile(c, f), box, withGrid);
          out.push(text(`帧 ${f} 的 [${zm.box.join(", ")}]，放大 ${zm.scale.toFixed(1)} 倍${withGrid ? "（网格标的是原截图坐标）" : ""}`), image(await jpeg(zm.png), "image/jpeg"));
          continue;
        }
        const file = withGrid ? await grid(frameFile(c, f)) : frameFile(c, f);
        out.push(text(`帧 ${f}${withGrid ? "（加了网格）" : ""}`), image(await jpeg(file), "image/jpeg"));
      }
      const defs = await listTemplates(c.app);
      for (const n of templates) {
        const d = defs.find((t) => t.name === n);
        if (!d) throw new Error(`没有模板「${n}」`);
        const png = await readFile(join(templatesDir(autoScriptDir(c.app)), d.file));
        out.push(text(`模板 ${n}（${JSON.stringify({ threshold: d.threshold, region: d.region, click: d.click, source: d.source?.box })}）`), image(png));
      }
      return out;
    },
  });

// ───────────── 第 1 段：读局 ─────────────

const writePlan = (c: AuthorCtx) =>
  tool({
    name: "write_plan",
    description:
      "写 plan.md（给人看的流程说明）和 plan.json（给程序检查用）。同名覆盖；可以多次写。" +
      "plan 里不用写 demos（程序自动填）；这一段不写各画面的 templates、maybe（第 2 段截模板时填）。返回帧覆盖的检查结果。",
    input: z.object({
      markdown: z.string().describe("plan.md 全文"),
      plan: PlanSchema.omit({ demos: true }),
    }),
    run: async ({ markdown, plan }) => {
      const full: Plan = { demos: [relative(ROOT_DIR, c.demoDir)], ...plan };
      await mkdir(goalScriptDir(c.app, c.goal), { recursive: true });
      await writeFile(planPath(c), JSON.stringify(full, null, 1) + "\n");
      await writeFile(planMdPath(c), markdown.trimEnd() + "\n");
      const { checkPlan } = await import("./checks.js");
      const r = await checkPlan(c);
      return `已写入 ${relative(ROOT_DIR, planPath(c))}、plan.md。\n${r.report}`;
    },
  });

// ───────────── 第 2 段：截模板 ─────────────

/** 已有模板的清单（list_templates 的结果；也放进每段开头的消息里，省一轮） */
export async function templateList(app: string): Promise<string> {
  const defs = await listTemplates(app);
  return defs.length ? defs.map((d) => JSON.stringify({ name: d.name, threshold: d.threshold, region: d.region, click: d.click, alts: d.alts?.length, note: d.note, source: d.source })).join("\n") : "还没有模板";
}

const r1 = (n: number) => (Number.isFinite(n) ? String(Math.round(n * 10) / 10) : "比不了");

/**
 * 截完、改完一个模板后，程序直接在演示的所有帧上量一遍：按 plan 里写的"哪些画面该认出"算出能用的阈值范围。
 * autoThreshold：模型这次没指定阈值时，分得开就由程序定阈值（省掉 find → set_template → scan_expect 的来回）。
 */
export async function evalTemplate(c: AuthorCtx, name: string, opts: { autoThreshold: boolean }): Promise<string> {
  const plan = await readPlan(planPath(c));
  const cov = await planCoverage(plan);
  const frames = cov.frames.filter((f) => cov.screenOf.has(f.id)).map((f) => ({ id: f.id, png: f.png, label: cov.screenOf.get(f.id)!.map((s) => s.name).join("/") }));
  const hits = await surveyTemplate(c.app, name, frames);
  const def = (await listTemplates(c.app)).find((t) => t.name === name)!;
  const on = plan.screens.filter((s) => s.templates?.includes(name));
  const maybe = plan.screens.filter((s) => s.maybe?.includes(name));
  if (!on.length)
    return (
      `在演示的 ${hits.length} 帧上：\n${formatSurvey(hits, def.threshold)}\n` +
      (maybe.length ? `只写在 maybe 里（${maybe.map((s) => s.name).join("、")}），不检查。` : "还没写进哪个画面：重新 crop_template 时带上 screens，或者用 set_screen_templates，程序才能按 plan 定阈值。")
    );
  const isOn = (id: string) => cov.screenOf.get(id)!.some((s) => s.templates?.includes(name));
  const isMaybe = (id: string) => cov.screenOf.get(id)!.some((s) => s.maybe?.includes(name));
  const want = hits.filter((h) => isOn(h.id));
  const other = hits.filter((h) => !isOn(h.id) && !isMaybe(h.id)).sort((a, b) => a.diff - b.diff);
  const lo = Math.max(...want.map((h) => h.diff));
  const hi = other[0]?.diff ?? Infinity;
  const lines = [
    `在演示上（应该认出的画面：${on.map((s) => s.name).join("、")}${maybe.length ? `；maybe：${maybe.map((s) => s.name).join("、")}` : ""}）：`,
    `应该认出的 ${want.length} 帧最大差 ${r1(lo)}；不该认出的帧里最像的：${other.slice(0, 4).map((h) => `${h.id.split("/")[1]}「${h.label}」差 ${r1(h.diff)}`).join("，") || "（没有别的帧）"}`,
  ];
  if (lo >= hi) {
    const worse = other.filter((h) => h.diff <= lo);
    const far = want.filter((h) => h.diff >= hi).sort((a, b) => b.diff - a.diff);
    lines.push(
      `✗ 分不开：应该认出的帧里 ${far.slice(0, 5).map((h) => `${h.id.split("/")[1]} 差 ${r1(h.diff)}`).join("、")} 还不如不该认出的像（${frameRanges(worse.map((h) => h.id))}）。`,
      `看一下这几帧：要是那些"不该认出"的帧上其实也有这个东西，把那个画面加进 screens 或 maybe；要是应该认出的帧上它变了样（动画、被挡住、位置不同超出 region），换一块固定不变、更有区分度的重截。`,
    );
    return lines.join("\n");
  }
  let threshold = def.threshold;
  if (opts.autoThreshold) {
    threshold = pickThreshold(lo, hi)!;
    if (threshold !== def.threshold) await setTemplate(c.app, name, { threshold });
    lines.push(`✓ 分得开，程序把阈值定成 ${threshold}（${r1(lo)} ≤ 阈值 < ${r1(hi)} 都行），不用再调。`);
  } else if (threshold >= lo && threshold < hi) {
    lines.push(`✓ 阈值 ${threshold} 在能用的范围里（${r1(lo)} ≤ 阈值 < ${r1(hi)}）。`);
  } else {
    lines.push(`✗ 阈值 ${threshold} 不在能用的范围里（${r1(lo)} ≤ 阈值 < ${r1(hi)}）：${threshold < lo ? "会漏认" : "会错认"}。用 set_template 改，或者重截时不写 threshold 让程序定。`);
  }
  if (lo > 25)
    lines.push(
      `注意：应该认出的帧之间自己就差到 ${r1(lo)}，说明这一块在同一个画面里会变（人物、动画、数字、背景）。这种模板真跑时靠不住：换一块固定不变的 UI（标题字、按钮、面板边角）。`,
    );
  if (hi - lo < 10) lines.push(`注意：范围只有 ${r1(hi - lo)} 宽，真跑时容易漏认或错认；最好换一块更有区分度的。`);
  return lines.join("\n");
}

const listTemplatesTool = (c: AuthorCtx) =>
  tool({
    name: "list_templates",
    latestOnly: true,
    description: "列出这款游戏已有的模板（所有目标共用）：名字、阈值、搜索范围、点击位置、说明、从哪截的",
    input: z.object({}),
    run: async () => templateList(c.app),
  });

const cropTool = (c: AuthorCtx, scope?: ScreenScope) =>
  tool({
    name: "crop_template",
    description:
      "从演示的一帧上截一块存成模板（同名覆盖），并写进 plan：screens 是每一帧都看得到它的画面（应该认出），maybe 是有时看得到的画面。" +
      "box 是 [x, y, 宽, 高]（截图像素）。region 是搜索范围 [x, y, 宽, 高]：模板位置固定时设上，又快又不容易错认。click 是要点的位置（相对模板左上角），不设就点模板中心。" +
      "截完程序自动在演示的所有帧上量一遍、定好阈值（不用写 threshold，也不用再 find / set_template / scan_expect），返回截下来的图和结果；" +
      "结果是「分不开」才需要换一块重截，重截用同一个名字覆盖，别起新名字。一次请求里可以同时截好几个模板。" +
      (scope?.candidates?.candidates.length ? "第一条消息里有程序算好的候选框（编号图）：写 candidate 编号就行，不用写 frame、box；候选都不合适才自己写 frame + box。" : ""),
    input: z.object({
      name: z.string().regex(TEMPLATE_NAME).describe("模板名：小写字母、数字、-"),
      candidate: z.number().int().positive().optional().describe("候选框的编号（有候选框时优先用它）"),
      frame: FrameNo.optional(),
      box: Box.optional().describe("自己截时写：[x, y, 宽, 高]"),
      clickAt: z.object({ x: z.number().int(), y: z.number().int() }).optional().describe("要点的位置，截图上的绝对坐标（程序换算成 click）；点模板中心就不写"),
      screens: z.array(z.string()).optional().describe("plan 里的画面名：这些画面每一帧都看得到这个模板。重截同名模板时不写就沿用 plan 里已有的"),
      maybe: z.array(z.string()).optional().describe("plan 里的画面名：有时看得到（认没认出都不算错）"),
      threshold: z.number().min(3).max(60).optional().describe("一般不写，由程序按演示定"),
      region: Box.optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
      note: z.string().optional().describe("是什么、用在哪个画面"),
    }),
    run: async ({ name, candidate, frame, box, clickAt, screens, maybe, threshold, region, click, note }) => {
      let file: string;
      if (candidate !== undefined) {
        const meta = await sharp(scope?.candidates?.png ?? frameFile(c, 1)).metadata();
        const cb = candidateBox(scope?.candidates, candidate, { width: meta.width ?? 750, height: meta.height ?? 1334 });
        file = cb.png;
        box = cb.box;
        region ??= cb.region;
      } else {
        if (!frame || !box) throw new Error("要写 candidate（候选框编号），或者 frame + box 自己截");
        file = frameFile(c, frame);
      }
      if (clickAt) click = relClick(box, clickAt);
      const plan = await readPlan(planPath(c));
      if (scope) {
        const other = (await listTemplates(c.app)).find((t) => t.name === name);
        if (other && scope.owned.get(name) !== scope.screen)
          throw new Error(
            `已经有模板「${name}」（${other.note ?? "没有说明"}），不是这个对话截的。它合适就直接用（set_screen_templates 把它写进你的画面），不合适就换个名字截`,
          );
        scope.owned.set(name, scope.screen);
        // 没写 screens、plan 里也还没用到它：默认就是这个对话负责的画面
        if (!screens && !plan.screens.some((x) => x.templates?.includes(name))) screens = [scope.screen];
      }
      const byName = new Map(plan.screens.map((s) => [s.name, s]));
      const unknown = [...(screens ?? []), ...(maybe ?? [])].filter((n) => !byName.has(n));
      if (unknown.length) throw new Error(`plan 里没有画面「${unknown.join("、")}」，有：${plan.screens.map((x) => x.name).join("、")}`);
      // 重截时不沿用上次的阈值：换了一块图，阈值要重新定
      const { png } = await cropTemplate(c.app, name, file, box, { threshold: threshold ?? 20, region, click, note });
      if (screens || maybe) {
        for (const s of plan.screens) {
          if (screens) {
            const has = s.templates?.includes(name);
            if (screens.includes(s.name) && !has) s.templates = [...(s.templates ?? []), name];
            else if (!screens.includes(s.name) && has) s.templates = s.templates!.filter((n) => n !== name);
          }
          if (maybe) {
            const rest = (s.maybe ?? []).filter((n) => n !== name);
            const next = maybe.includes(s.name) && !s.templates?.includes(name) ? [...rest, name] : rest;
            if (next.length) s.maybe = next;
            else delete s.maybe;
          }
        }
        await writeFile(planPath(c), JSON.stringify(plan, null, 1) + "\n");
      }
      const report = await evalTemplate(c, name, { autoThreshold: threshold === undefined });
      return [text(`已截模板 ${name}（${box[2]}×${box[3]}）${screens ? `，写进画面：${screens.join("、")}` : ""}`), image(png), text(report)];
    },
  });

const setTemplateTool = (c: AuthorCtx, scope?: ScreenScope) =>
  tool({
    name: "set_template",
    description: "改模板的参数，不重截。region、click 传 null 表示去掉",
    input: z.object({
      name: z.string(),
      threshold: z.number().min(3).max(60).optional(),
      region: Box.nullable().optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).nullable().optional(),
      note: z.string().optional(),
    }),
    run: async ({ name, ...p }) => {
      if (scope && scope.owned.get(name) !== scope.screen) throw new Error(`「${name}」不是这个对话截的，别的画面在用，不能改它的参数；不合适就自己另截一个`);
      const def = await setTemplate(c.app, name, p);
      return `已改：${JSON.stringify(def)}\n${await evalTemplate(c, name, { autoThreshold: false })}`;
    },
  });

const removeTemplateTool = (c: AuthorCtx, scope?: ScreenScope) =>
  tool({
    name: "remove_template",
    description: "删掉一个模板（png 和 templates.json 里的一项），plan 里各画面对它的引用也一起去掉。别的目标的脚本可能在用，只删这次截坏的",
    input: z.object({ name: z.string() }),
    run: async ({ name }) => {
      if (scope && scope.owned.get(name) !== scope.screen) throw new Error(`「${name}」不是这个对话截的，不能删；不想用就别写进你的画面`);
      await removeTemplate(c.app, name);
      scope?.owned.delete(name);
      const plan = await readPlan(planPath(c));
      const from: string[] = [];
      for (const s of plan.screens) {
        if (!s.templates?.includes(name) && !s.maybe?.includes(name)) continue;
        from.push(s.name);
        if (s.templates) s.templates = s.templates.filter((n) => n !== name);
        if (s.templates && !s.templates.length) delete s.templates;
        if (s.maybe) s.maybe = s.maybe.filter((n) => n !== name);
        if (s.maybe && !s.maybe.length) delete s.maybe;
      }
      if (from.length) await writeFile(planPath(c), JSON.stringify(plan, null, 1) + "\n");
      return `已删除 ${name}${from.length ? `，也从这些画面里去掉了：${from.join("、")}` : ""}`;
    },
  });

const findTool = (c: AuthorCtx) =>
  tool({
    name: "find",
    description:
      "在演示的帧上找模板。给 frames：每一帧上每个模板找到的所有位置和像素差，没找到时给最像的一处。" +
      "不给 frames（要给 names）：在演示的所有帧上量这几个模板，列出认出了哪些帧、没认出里最像的几帧",
    input: z.object({
      frame: FrameNo.optional(),
      frames: z.array(FrameNo).optional().describe("一次找几帧"),
      names: z.array(z.string()).optional().describe("只找这些；不写就找全部"),
    }),
    run: async ({ frame, frames = [], names }) => {
      const list = frame ? [frame, ...frames] : frames;
      if (list.length) return (await Promise.all(list.map(async (f) => `帧 ${f}：\n${await findText(c.app, frameFile(c, f), names)}`))).join("\n\n");
      if (!names?.length) throw new Error('要给 frames（看这几帧上的模板）或者 names（看这几个模板在所有帧上认出了哪些），比如 {"frames":[12,13],"names":["模板名"]}');
      const out: string[] = [];
      for (const n of names) out.push(`${n}：\n${await evalTemplate(c, n, { autoThreshold: false })}`);
      return out.join("\n\n");
    },
  });

const setScreenTemplates = (c: AuthorCtx, scope?: ScreenScope) =>
  tool({
    name: "set_screen_templates",
    description:
      "改 plan.json 里一个画面的模板：templates 是这个画面每一帧都看得到的（应该认出，别的画面的帧上不应该认出），" +
      "maybe 是有时看得到的（认没认出都不算错）。只改这两项，画面、帧、tapAreas 等不能改",
    input: z.object({ screen: z.string().describe("画面名"), templates: z.array(z.string()), maybe: z.array(z.string()).optional() }),
    run: async ({ screen, templates, maybe }) => {
      if (scope && screen !== scope.screen) throw new Error(`这个对话只负责「${scope.screen}」，不能整个改别的画面的模板；你截的模板别的画面也看得到时，在 crop_template 的 screens / maybe 里写上那个画面`);
      const plan = await readPlan(planPath(c));
      const s = plan.screens.find((x) => x.name === screen);
      if (!s) throw new Error(`plan 里没有画面「${screen}」，有：${plan.screens.map((x) => x.name).join("、")}`);
      const known = new Set((await listTemplates(c.app)).map((t) => t.name));
      const unknown = [...templates, ...(maybe ?? [])].filter((n) => !known.has(n));
      if (unknown.length) throw new Error(`还没有这些模板：${unknown.join("、")}`);
      s.templates = templates;
      if (maybe?.length) s.maybe = maybe;
      else delete s.maybe;
      await writeFile(planPath(c), JSON.stringify(plan, null, 1) + "\n");
      const scan = formatScanExpect(await scanExpect(c.app, plan, [...templates, ...(maybe ?? [])]));
      return `已改「${screen}」：templates ${JSON.stringify(templates)}${maybe?.length ? `，maybe ${JSON.stringify(maybe)}` : ""}\n${scan}`;
    },
  });

const scanExpectTool = (c: AuthorCtx) =>
  tool({
    name: "scan_expect",
    latestOnly: true,
    description:
      "按 plan.json 检查模板：每个模板应该在哪些帧认出、哪些帧不该认出，列出漏认、错认的帧和像素差，" +
      "以及阈值能取的范围（应该认出的最大差 ≤ 阈值 < 不该认出的最小差）",
    input: z.object({ names: z.array(z.string()).optional().describe("只查这些；不写就查全部") }),
    run: async ({ names }) => formatScanExpect(await scanExpect(c.app, await readPlan(planPath(c)), names)),
  });

// ───────────── 第 3 段：写规则 ─────────────

/** 能读的文件：这款游戏的自动脚本、脚本引擎的写法说明 */
export const READABLE = ["src/script/rules.ts", "src/script/game.ts", "src/script/templates.ts", "src/guide.ts"];

const readFileTool = (c: AuthorCtx) =>
  tool({
    name: "read_file",
    description: `读文本文件：autoscripts/${c.app}/ 下的文件，或者 ${READABLE.join("、")}（脚本引擎，看 API 用）`,
    input: z.object({ path: z.string().describe("相对仓库根的路径") }),
    run: async ({ path }) => {
      const abs = resolve(ROOT_DIR, path);
      const rel = relative(ROOT_DIR, abs);
      const own = autoScriptDir(c.app);
      if (!READABLE.includes(rel) && !(abs.startsWith(own + sep) && !rel.endsWith(".png"))) throw new Error(`不能读 ${path}`);
      return readFile(abs, "utf8");
    },
  });

const exec = promisify(execFile);

/** 只对这一个脚本做类型检查（用 autoscripts/tsconfig.json 跑一遍 tsc，只留这个文件的错误） */
export async function typecheckScript(file: string): Promise<string[]> {
  const tsc = join(ROOT_DIR, "node_modules", ".bin", "tsc");
  const rel = relative(ROOT_DIR, file);
  try {
    await exec(tsc, ["--noEmit", "-p", join(ROOT_DIR, "autoscripts")], { cwd: ROOT_DIR, maxBuffer: 16 << 20 });
    return [];
  } catch (err) {
    const out = String((err as { stdout?: string }).stdout ?? "");
    return out.split("\n").filter((l) => l.startsWith(rel));
  }
}

const writeScript = (c: AuthorCtx) =>
  tool({
    name: "write_script",
    description:
      `写 autoscripts/${c.app}/${c.goal}/script.ts（整份覆盖），然后做类型检查、试着加载。返回错误；没有错误就接着用 dry 空跑`,
    input: z.object({ content: z.string().describe("script.ts 全文") }),
    run: async ({ content }) => {
      const file = scriptPath(goalScriptDir(c.app, c.goal));
      await mkdir(goalScriptDir(c.app, c.goal), { recursive: true });
      await writeFile(file, content.trimEnd() + "\n");
      const r = await verifyScript(c.app, c.goal);
      return r.endsWith("都通过。") ? `${r}接着用 dry 空跑；之后小改用 edit_script` : r;
    },
  });

/** 写完脚本后：类型检查、试着加载（加载时按白名单检查写法，见 script/source.ts）；返回给模型看的结果 */
async function verifyScript(app: string, goal: string): Promise<string> {
  const file = scriptPath(goalScriptDir(app, goal));
  const errors = await typecheckScript(file);
  if (errors.length) return `已写入，但类型检查有错：\n${errors.join("\n")}`;
  const { loadScript } = await import("../script/load.js");
  try {
    await loadScript(goalScriptDir(app, goal), goal, { fresh: true });
  } catch (err) {
    return `已写入，类型检查通过，但加载出错：${(err as Error).message}`;
  }
  return "已写入，类型检查、加载都通过。";
}

/** 按顺序做几处替换；每处的 old 在当时的文本里必须正好出现一次，有一处不行就整个不改 */
export function applyEdits(src: string, edits: { old: string; new: string }[]): string {
  let out = src;
  for (const [i, e] of edits.entries()) {
    if (e.old === e.new) throw new Error(`第 ${i + 1} 处：old 和 new 一样`);
    const n = e.old ? out.split(e.old).length - 1 : 0;
    if (n !== 1)
      throw new Error(
        `第 ${i + 1} 处：old 在脚本里${n ? `出现了 ${n} 次，多带几行上下文让它只出现一次` : "找不到（要和脚本里的文字一字不差，包括缩进、引号、全角半角）；先 read_file 看现在的脚本"}。一处都没改。`,
      );
    out = out.replace(e.old, () => e.new);
  }
  return out;
}

/** 局部改 script.ts（author 写规则、train 修洞共用）：改一条规则不用把整份脚本重写一遍 */
export const editScriptTool = (c: { app: string; goal: string }) =>
  tool({
    name: "edit_script",
    description:
      `局部改 autoscripts/${c.app}/${c.goal}/script.ts：edits 里每一处把 old 换成 new（old 要和脚本里的文字一字不差，并且只出现一次；加新规则就拿它前面那一行当 old，new 里写那一行加上新规则）。` +
      "几处一起改放在同一次调用里；有一处对不上就整个不改。改完做类型检查、试着加载，返回错误。已有脚本时用它，别用 write_script 整份重写",
    input: z.object({
      edits: z
        .array(z.object({ old: z.string().min(1).describe("脚本里现有的一段文字，只出现一次"), new: z.string().describe("换成这段；空字符串就是删掉") }))
        .min(1),
    }),
    run: async ({ edits }) => {
      const file = scriptPath(goalScriptDir(c.app, c.goal));
      const src = await readFile(file, "utf8").catch(() => null);
      if (src === null) throw new Error("还没有 script.ts，先用 write_script 写");
      await writeFile(file, applyEdits(src, edits).trimEnd() + "\n");
      return `${await verifyScript(c.app, c.goal)}（改了 ${edits.length} 处）`;
    },
  });

const dryTool = (c: AuthorCtx) =>
  tool({
    name: "dry",
    latestOnly: true,
    description:
      "在演示上空跑 script.ts：把帧按顺序喂给脚本，逐帧按 plan.json 判脚本做得对不对（tapAreas 里点哪都算对、wait 的画面没点也算对、optional 的帧不算），" +
      "其余和人实际点的位置比。返回对不上的帧、每条规则用了几次、对上率。画面不会因为脚本的动作而变，所以只看每个画面脚本认成什么、打算做什么",
    input: z.object({ all: z.boolean().optional().describe("true：列出每一帧（默认只列对不上的）") }),
    run: async ({ all }) => {
      const r = await dry(c.app, c.goal, [c.demoDir], { fresh: true });
      const frames = r.steps.flatMap((s) => s.frames).filter((f) => all || (f.verdict !== "对上" && f.verdict !== "可选" && f.verdict !== "没有动作"));
      return `${frames.map(formatFrame).join("\n")}\n\n${formatDry(r)}`.trim();
    },
  });

// ───────────── 每段的工具 ─────────────

export function planTools(c: AuthorCtx): AgentTool[] {
  return [view(c), writePlan(c)];
}

export function templateTools(c: AuthorCtx, scope?: ScreenScope): AgentTool[] {
  return [view(c), listTemplatesTool(c), cropTool(c, scope), setTemplateTool(c, scope), removeTemplateTool(c, scope), findTool(c), setScreenTemplates(c, scope), scanExpectTool(c)];
}

export function ruleTools(c: AuthorCtx): AgentTool[] {
  return [view(c), listTemplatesTool(c), findTool(c), readFileTool(c), writeScript(c), editScriptTool(c), dryTool(c)];
}

export const demoName = (c: AuthorCtx) => basename(c.demoDir);
