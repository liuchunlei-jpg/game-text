/**
 * train 第 ③④ 步：把一个漏洞交给模型修，再由程序验收（docs/auto-onboarding.md「train」）。
 *
 * 每个漏洞一次新的对话：脚本全文、plan.md、那条漏洞的说明和截图（交给 AI 的帧用标了框的 mark.png）。
 * 工具都是我们自己写的函数，没有 shell：看图、改模板、读写脚本、在演示上空跑、按 plan 检查模板、写 hints。
 *
 * 修改前把 autoscripts/<app>/ 和 hints 快照到 temp/，验收退步就整份还原，绝不把改坏的东西留下。
 */
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Config } from "../config.js";
import type { Llm } from "../llm/client.js";
import { image, runAgent, text, tool, type AgentTool, type CheckResult, type RunResult } from "../llm/loop.js";
import { autoScriptDir, gameHintsPath, goalScriptDir, ROOT_DIR, runsDir } from "../paths.js";
import { dry, formatDry, formatFrame, formatScanExpect, readPlan, runFrames, scanExpect } from "../script/check.js";
import { cropTemplate, findText, listTemplates, removeTemplate, setTemplate, TEMPLATE_NAME } from "../script/edit.js";
import { loadScript, scriptPath } from "../script/load.js";
import { grid } from "../author/prepare.js";
import { READABLE, typecheckScript } from "../author/tools.js";
import { formatHole, type Hole } from "./holes.js";
import { fixPrompt } from "./prompts.js";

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
}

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
  return { dry: d, badTemplates: bad };
}

/** 程序验收：类型、加载、dry 不退步、scan 不漏认错认变多 */
async function checkFix(ctx: TrainCtx, base: Baseline): Promise<CheckResult> {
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

  return { ok, report: lines.join("\n") };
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
  const m = /^([^/\\]+)\/(\d{4})$/.exec(ref.trim());
  if (!m) throw new Error(`帧要写成「局目录名/NNNN」，比如 ${basename(ctx.runDirs[0] ?? "20261211-120000-1-run")}/0012：${ref}`);
  const dir = ctx.runDirs.find((d) => basename(d) === m[1]);
  if (!dir) throw new Error(`这一轮没有局「${m[1]}」，有：${ctx.runDirs.map((d) => basename(d)).join("、") || "（没有）"}`);
  return join(dir, `${m[2]}.png`);
}

const jpegImage = async (file: string) => image(await jpeg(file), "image/jpeg");

const view = (ctx: TrainCtx) =>
  tool({
    name: "view",
    description: `看这一轮跑局的截图，一次最多 ${MAX_IMAGES} 张。frames 写成「局目录名/NNNN」（比如 20261211-120000-1-run/0012）。grid: true 时加坐标网格（每 100 像素一条线），读坐标用。`,
    input: z.object({
      frames: z.array(z.string()).min(1),
      grid: z.boolean().optional().describe("加坐标网格"),
    }),
    run: async ({ frames, grid: withGrid }) => {
      if (frames.length > MAX_IMAGES) throw new Error(`一次最多看 ${MAX_IMAGES} 张`);
      const out: Awaited<ReturnType<AgentTool["run"]>> = [];
      for (const ref of frames) {
        const file = withGrid ? await grid(framePath(ctx, ref)) : framePath(ctx, ref);
        out.push(text(`帧 ${ref}${withGrid ? "（加了网格）" : ""}`), await jpegImage(file));
      }
      return out;
    },
  });

const listTemplatesTool = (ctx: TrainCtx) =>
  tool({
    name: "list_templates",
    description: "列出这款游戏已有的模板（所有目标共用）：名字、阈值、搜索范围、点击位置、说明、从哪截的",
    input: z.object({}),
    run: async () => {
      const defs = await listTemplates(ctx.app);
      return defs.length ? defs.map((d) => JSON.stringify({ name: d.name, threshold: d.threshold, region: d.region, click: d.click, note: d.note, source: d.source })).join("\n") : "还没有模板";
    },
  });

const cropTool = (ctx: TrainCtx) =>
  tool({
    name: "crop_template",
    description:
      "从这一轮的某一帧上截一块存成模板（同名覆盖）。box 是 [x, y, 宽, 高]（截图像素）。" +
      "region 是搜索范围 [x, y, 宽, 高]：位置固定时设上，又快又不容易错认。click 是点的位置（相对模板左上角），不设就点中心。返回截下来的图。",
    input: z.object({
      name: z.string().regex(TEMPLATE_NAME).describe("模板名：小写字母、数字、-"),
      frame: z.string().describe("局目录名/NNNN"),
      box: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]),
      threshold: z.number().positive().optional().describe("像素差不超过它算找到；默认 20"),
      region: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
      note: z.string().optional().describe("是什么、用在哪个画面"),
    }),
    run: async ({ name, frame, box, threshold, region, click, note }) => {
      const { def, png } = await cropTemplate(ctx.app, name, framePath(ctx, frame), box, { threshold, region, click, note });
      return [text(`已截模板 ${name}（${box[2]}×${box[3]}，阈值 ${def.threshold}）`), image(png)];
    },
  });

const setTemplateTool = (ctx: TrainCtx) =>
  tool({
    name: "set_template",
    description: "改模板的参数，不重截。region、click 传 null 表示去掉",
    input: z.object({
      name: z.string(),
      threshold: z.number().positive().optional(),
      region: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).nullable().optional(),
      click: z.object({ x: z.number().int(), y: z.number().int() }).nullable().optional(),
      note: z.string().optional(),
    }),
    run: async ({ name, ...p }) => `已改：${JSON.stringify(await setTemplate(ctx.app, name, p))}`,
  });

const findTool = (ctx: TrainCtx) =>
  tool({
    name: "find",
    description: "在这一轮的某一帧上找模板：每个模板找到的所有位置和像素差；没找到时给最像的一处",
    input: z.object({ frame: z.string(), names: z.array(z.string()).optional().describe("只找这些；不写就找全部") }),
    run: async ({ frame, names }) => findText(ctx.app, framePath(ctx, frame), names),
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

function fixTools(ctx: TrainCtx): AgentTool[] {
  return [view(ctx), listTemplatesTool(ctx), cropTool(ctx), setTemplateTool(ctx), findTool(ctx), readFileTool(ctx), writeScript(ctx), dryTool(ctx), scanTool(ctx), addHint(ctx)];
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
}

export interface FixOutcome {
  result: RunResult;
  check: CheckResult;
  /** 验收没通过，修改已经还原 */
  restored: boolean;
}

export async function fixHole(o: FixOptions): Promise<FixOutcome> {
  const { ctx, hole } = o;
  const base = await baseline(ctx);
  const snap = await snapshot(ctx.app);
  try {
    const script = await readFile(scriptPath(goalScriptDir(ctx.app, ctx.goal)), "utf8").catch(() => "（还没有 script.ts）");
    const planMd = await readFile(join(goalScriptDir(ctx.app, ctx.goal), "plan.md"), "utf8").catch(() => null);
    const before = await listTemplates(ctx.app);
    const templates = before.map((t) => t.name);

    const prompt: BetaContentBlockParam[] = [
      text(
        `这一轮跑出来的漏洞：\n\n${formatHole(hole, 0)}\n\n` +
          `## 现在的脚本 autoscripts/${ctx.app}/${ctx.goal}/script.ts\n\`\`\`ts\n${script}\n\`\`\`\n` +
          (planMd ? `\n## plan.md\n${planMd}\n` : "") +
          `\n## 已有的模板\nautoscripts/${ctx.app}/templates/：${templates.join("、") || "（没有）"}\n\n` +
          `请修这一条漏洞。需要看别的帧用 view（写法「局目录名/NNNN」）。`,
      ),
    ];
    for (const f of hole.frames) {
      prompt.push(text(`帧 ${f.ref}${f.ai ? `\nAI 当时的动作：${f.ai}` : ""}`));
      prompt.push(await jpegImage(f.mark ?? f.png));
    }

    const result = await runAgent({
      llm: o.llm,
      system: await fixPrompt(o.config),
      prompt,
      tools: fixTools(ctx),
      maxTurns: o.maxTurns,
      maxCostUsd: o.maxCostUsd,
      transcript: o.transcript,
      check: () => checkFix(ctx, base),
      maxChecks: 2,
      log: o.log,
    });

    // 到了轮数/花费上限时模型没机会说"做完了"，程序自己再验一次
    const check = result.check ?? (await checkFix(ctx, base));
    const restored = !check.ok;
    if (restored) await restore(ctx.app, snap);
    else {
      // 模型为了看画面顺手截的 tmp-* 模板不留在共用模板里（修改前就有的不动）
      const old = new Set(before.map((t) => t.name));
      for (const t of await listTemplates(ctx.app)) if (!old.has(t.name) && /^tmp[-_]/i.test(t.name)) await removeTemplate(ctx.app, t.name);
    }
    return { result, check, restored };
  } catch (err) {
    // 模型调用失败、进程出错：改了什么都不留
    await restore(ctx.app, snap);
    throw err;
  } finally {
    await rm(snap, { recursive: true, force: true });
  }
}
