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
import { dry, formatDry, formatFrame, formatScanExpect, PlanSchema, readPlan, scanExpect, type Plan } from "../script/check.js";
import { cropTemplate, findText, listTemplates, removeTemplate, setTemplate, TEMPLATE_NAME } from "../script/edit.js";
import { scriptPath } from "../script/load.js";
import { templatesDir } from "../script/templates.js";
import { grid } from "./prepare.js";

export interface AuthorCtx {
  app: string;
  goal: string;
  /** 依据的局（绝对路径） */
  demoDir: string;
}

export const planPath = (c: AuthorCtx) => join(goalScriptDir(c.app, c.goal), "plan.json");
export const planMdPath = (c: AuthorCtx) => join(goalScriptDir(c.app, c.goal), "plan.md");

/** 一次最多看几张图 */
const MAX_IMAGES = 8;
/** 给模型的图用 JPEG：PNG 截图一张上 MB，每轮都要重发整段对话，太大 */
const jpeg = (input: Buffer | string) => sharp(input).jpeg({ quality: 82 }).toBuffer();

const frameFile = (c: AuthorCtx, n: number) => join(c.demoDir, `${String(n).padStart(4, "0")}.png`);
const FrameNo = z.number().int().positive().describe("演示的帧号（timeline.md 第一列）");
const Box = z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]);

// ───────────── 看图（三段都有） ─────────────

const view = (c: AuthorCtx) =>
  tool({
    name: "view",
    description:
      `看图，一次最多 ${MAX_IMAGES} 张：演示的原图（frames）、缩略图拼图（sheets，每张 12 帧）、已经截好的模板（templates）。` +
      "grid: true 时原图上加坐标网格（每 100 像素一条线，标着数），读坐标用。坐标都是截图像素。",
    input: z.object({
      frames: z.array(FrameNo).optional(),
      sheets: z.array(z.number().int().positive()).optional().describe("拼图编号（sheet-01 是 1）"),
      templates: z.array(z.string()).optional().describe("模板名"),
      grid: z.boolean().optional().describe("原图上加坐标网格"),
    }),
    run: async ({ frames = [], sheets = [], templates = [], grid: withGrid }) => {
      if (frames.length + sheets.length + templates.length > MAX_IMAGES) throw new Error(`一次最多看 ${MAX_IMAGES} 张`);
      if (!frames.length && !sheets.length && !templates.length) throw new Error("frames、sheets、templates 至少给一个");
      const out: Awaited<ReturnType<AgentTool["run"]>> = [];
      for (const s of sheets) {
        out.push(text(`拼图 ${s}`), image(await jpeg(join(c.demoDir, "author", `sheet-${String(s).padStart(2, "0")}.png`)), "image/jpeg"));
      }
      for (const f of frames) {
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

const listTemplatesTool = (c: AuthorCtx) =>
  tool({
    name: "list_templates",
    description: "列出这款游戏已有的模板（所有目标共用）：名字、阈值、搜索范围、点击位置、说明、从哪截的",
    input: z.object({}),
    run: async () => {
      const defs = await listTemplates(c.app);
      return defs.length ? defs.map((d) => JSON.stringify({ name: d.name, threshold: d.threshold, region: d.region, click: d.click, note: d.note, source: d.source })).join("\n") : "还没有模板";
    },
  });

const cropTool = (c: AuthorCtx) =>
  tool({
    name: "crop_template",
    description:
      "从演示的一帧上截一块存成模板（同名覆盖）。box 是 [x, y, 宽, 高]（截图像素）。" +
      "region 是搜索范围 [x, y, 宽, 高]：模板位置固定时设上，又快又不容易错认。click 是要点的位置（相对模板左上角），不设就点模板中心。返回截下来的图。",
    input: z.object({
      name: z.string().regex(TEMPLATE_NAME).describe("模板名：小写字母、数字、-"),
      frame: FrameNo,
      box: Box,
      threshold: z.number().positive().optional().describe("像素差不超过它算找到；默认 20"),
      region: Box.optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
      note: z.string().optional().describe("是什么、用在哪个画面"),
    }),
    run: async ({ name, frame, box, threshold, region, click, note }) => {
      const { def, png } = await cropTemplate(c.app, name, frameFile(c, frame), box, { threshold, region, click, note });
      return [text(`已截模板 ${name}（${box[2]}×${box[3]}，阈值 ${def.threshold}）`), image(png)];
    },
  });

const setTemplateTool = (c: AuthorCtx) =>
  tool({
    name: "set_template",
    description: "改模板的参数，不重截。region、click 传 null 表示去掉",
    input: z.object({
      name: z.string(),
      threshold: z.number().positive().optional(),
      region: Box.nullable().optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).nullable().optional(),
      note: z.string().optional(),
    }),
    run: async ({ name, ...p }) => `已改：${JSON.stringify(await setTemplate(c.app, name, p))}`,
  });

const removeTemplateTool = (c: AuthorCtx) =>
  tool({
    name: "remove_template",
    description: "删掉一个模板（png 和 templates.json 里的一项）。别的目标的脚本可能在用，只删这次截坏的",
    input: z.object({ name: z.string() }),
    run: async ({ name }) => {
      await removeTemplate(c.app, name);
      return `已删除 ${name}`;
    },
  });

const findTool = (c: AuthorCtx) =>
  tool({
    name: "find",
    description: "在演示的一帧上找模板：每个模板找到的所有位置和像素差；没找到时给最像的一处",
    input: z.object({ frame: FrameNo, names: z.array(z.string()).optional().describe("只找这些；不写就找全部") }),
    run: async ({ frame, names }) => findText(c.app, frameFile(c, frame), names),
  });

const setScreenTemplates = (c: AuthorCtx) =>
  tool({
    name: "set_screen_templates",
    description:
      "改 plan.json 里一个画面的模板：templates 是这个画面每一帧都看得到的（应该认出，别的画面的帧上不应该认出），" +
      "maybe 是有时看得到的（认没认出都不算错）。只改这两项，画面、帧、tapAreas 等不能改",
    input: z.object({ screen: z.string().describe("画面名"), templates: z.array(z.string()), maybe: z.array(z.string()).optional() }),
    run: async ({ screen, templates, maybe }) => {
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
      return `已改「${screen}」：templates ${JSON.stringify(templates)}${maybe?.length ? `，maybe ${JSON.stringify(maybe)}` : ""}`;
    },
  });

const scanExpectTool = (c: AuthorCtx) =>
  tool({
    name: "scan_expect",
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

/** 只对这一个脚本做类型检查（用项目的 tsconfig 跑一遍 tsc，只留这个文件的错误） */
export async function typecheckScript(file: string): Promise<string[]> {
  const tsc = join(ROOT_DIR, "node_modules", ".bin", "tsc");
  const rel = relative(ROOT_DIR, file);
  try {
    await exec(tsc, ["--noEmit", "-p", ROOT_DIR], { cwd: ROOT_DIR, maxBuffer: 16 << 20 });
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
      const errors = await typecheckScript(file);
      if (errors.length) return `已写入，但类型检查有错：\n${errors.join("\n")}`;
      const { loadScript } = await import("../script/load.js");
      try {
        await loadScript(goalScriptDir(c.app, c.goal), c.goal, { fresh: true });
      } catch (err) {
        return `已写入，类型检查通过，但加载出错：${(err as Error).message}`;
      }
      return "已写入，类型检查、加载都通过。接着用 dry 空跑";
    },
  });

const dryTool = (c: AuthorCtx) =>
  tool({
    name: "dry",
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

export function templateTools(c: AuthorCtx): AgentTool[] {
  return [view(c), listTemplatesTool(c), cropTool(c), setTemplateTool(c), removeTemplateTool(c), findTool(c), setScreenTemplates(c), scanExpectTool(c)];
}

export function ruleTools(c: AuthorCtx): AgentTool[] {
  return [view(c), listTemplatesTool(c), findTool(c), readFileTool(c), writeScript(c), dryTool(c)];
}

export const demoName = (c: AuthorCtx) => basename(c.demoDir);
