/**
 * 画面模板的工具：从录像截图里截模板、在录像上标定阈值。写游戏脚本（knowledge/<appId>/<goalId>/script.ts）时用。
 *
 * 用法：
 *   npm run g -- template crop <app> <name> <截图.png> <x> <y> <w> <h> [--threshold 20] [--region x,y,w,h] [--click x,y] [--note 说明]
 *       截一块存成 knowledge/<app>/templates/<name>.png，写进 templates.json（同名覆盖）。坐标是截图像素
 *   npm run g -- template scan <app> <局的目录或截图>... [--names a,b]
 *       每一帧每个模板最像的一处的像素差（✓ 表示不超过阈值），最后按模板汇总：在哪些帧认出来、认出来的最大差、没认出来的最小差。
 *       挑阈值：在该认出的帧都认出、不该认出的帧都认不出
 *   npm run g -- template find <app> <截图.png> [--names a,b]
 *       一张截图上每个模板所有找到的位置
 *   npm run g -- template dry <app> <goal> <局的目录> [--step 步骤id]
 *       空跑游戏脚本：把这一局的截图按顺序当成画面喂给脚本（每看一眼换下一帧），只打印脚本每一步要做什么，不开浏览器、不调用 AI。
 *       画面不会因为脚本的动作而变，所以只能看"每个画面脚本认成什么、打算点哪里"，不能证明能走通
 */
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { loadConfig } from "../config.js";
import type { Frame } from "../frames.js";
import { Guides } from "../guide.js";
import { Knowledge } from "../memory/knowledge.js";
import { goalKnowledgeDir, knowledgeDir, ROOT_DIR } from "../paths.js";
import { Game, ScriptStop, type Host } from "./game.js";
import { loadScript } from "./load.js";
import { formatRuleHits } from "./rules.js";
import { readTemplatesFile, Templates, templatesDir, type TemplateDef, type TemplatesFile } from "./templates.js";

const nums = (s: string | undefined, n: number, what: string): number[] | undefined => {
  if (s === undefined) return undefined;
  const v = s.split(",").map(Number);
  if (v.length !== n || v.some((x) => !Number.isFinite(x))) throw new Error(`--${what} 要 ${n} 个数，用逗号隔开：${s}`);
  return v;
};

async function crop(args: string[], opts: Record<string, string | undefined>) {
  const [app, name, png, ...box] = args;
  const [x, y, w, h] = box.map(Number);
  if (!app || !name || !png || [x, y, w, h].some((v) => !Number.isFinite(v))) throw new Error("用法：template crop <app> <name> <截图.png> <x> <y> <w> <h>");
  const dir = templatesDir(knowledgeDir(app));
  await mkdir(dir, { recursive: true });
  const meta = await sharp(png).metadata();
  const file: TemplatesFile = (await readTemplatesFile(dir)) ?? { screenWidth: meta.width ?? 750, templates: [] };
  if (meta.width !== file.screenWidth) throw new Error(`截图宽 ${meta.width}，模板按 ${file.screenWidth} 存，先缩放截图`);
  await sharp(png).extract({ left: x, top: y, width: w, height: h }).png().toFile(join(dir, `${name}.png`));
  const old = file.templates.find((t) => t.name === name);
  const region = nums(opts.region, 4, "region") as TemplateDef["region"];
  const click = nums(opts.click, 2, "click");
  const def: TemplateDef = {
    name,
    file: `${name}.png`,
    threshold: opts.threshold !== undefined ? Number(opts.threshold) : (old?.threshold ?? 20),
    ...(region ? { region } : old?.region ? { region: old.region } : {}),
    ...(click ? { click: { x: click[0], y: click[1] } } : old?.click ? { click: old.click } : {}),
    ...(opts.note ? { note: opts.note } : old?.note ? { note: old.note } : {}),
    source: { png: relative(ROOT_DIR, resolve(png)), box: [x, y, w, h] },
  };
  file.templates = [...file.templates.filter((t) => t.name !== name), def];
  await writeFile(join(dir, "templates.json"), JSON.stringify(file, null, 1));
  console.log(`已写入 ${relative(ROOT_DIR, join(dir, def.file))}（${w}×${h}，阈值 ${def.threshold}）`);
}

/** 目录展开成里面的 NNNN.png（不含 .mark.png），文件原样 */
async function framesOf(paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    if ((await stat(p)).isDirectory()) {
      const fs = (await readdir(p)).filter((f) => /^\d{4}\.png$/.test(f)).sort();
      out.push(...fs.map((f) => join(p, f)));
    } else out.push(p);
  }
  return out;
}

async function scan(args: string[], opts: Record<string, string | undefined>) {
  const [app, ...paths] = args;
  if (!app || !paths.length) throw new Error("用法：template scan <app> <局的目录或截图>...");
  const t = await Templates.load(templatesDir(knowledgeDir(app)));
  const names = opts.names ? opts.names.split(",") : t.names;
  const frames = await framesOf(paths);
  const sum = new Map<string, { hit: string[]; maxHit: number; minMiss: number; minMissAt: string }>();
  for (const n of names) sum.set(n, { hit: [], maxHit: 0, minMiss: Infinity, minMissAt: "" });
  for (const f of frames) {
    const img = await t.image(await sharp(f).png().toBuffer());
    const tag = `${basename(join(f, ".."))}/${basename(f, ".png")}`;
    const cells: string[] = [];
    for (const n of names) {
      const best = t.search(img, n, { threshold: Infinity })[0];
      const lim = t.def(n).threshold;
      const s = sum.get(n)!;
      if (!best) {
        cells.push(`${n}=-`);
        continue;
      }
      const ok = best.diff <= lim;
      if (ok) {
        s.hit.push(tag);
        s.maxHit = Math.max(s.maxHit, best.diff);
      } else if (best.diff < s.minMiss) {
        s.minMiss = best.diff;
        s.minMissAt = `${tag}@${best.cx},${best.cy}`;
      }
      cells.push(`${n}=${best.diff}${ok ? `✓(${best.cx},${best.cy})` : ""}`);
    }
    img.delete();
    console.log(`${tag}  ${cells.join("  ")}`);
  }
  console.log("\n汇总（认出 = 像素差不超过阈值）：");
  for (const [n, s] of sum) {
    console.log(
      `  ${n}（阈值 ${t.def(n).threshold}）：认出 ${s.hit.length} 帧，最大差 ${s.maxHit}；没认出的最小差 ${Number.isFinite(s.minMiss) ? `${s.minMiss}（${s.minMissAt}）` : "-"}` +
        (s.hit.length ? `\n    ${s.hit.join(" ")}` : ""),
    );
  }
}

async function find(args: string[], opts: Record<string, string | undefined>) {
  const [app, png] = args;
  if (!app || !png) throw new Error("用法：template find <app> <截图.png>");
  const t = await Templates.load(templatesDir(knowledgeDir(app)));
  const img = await t.image(await sharp(png).png().toBuffer());
  for (const n of opts.names ? opts.names.split(",") : t.names) {
    const hits = t.search(img, n, { all: true });
    console.log(`${n}：${hits.length ? hits.map((h) => `(${h.cx},${h.cy}) 差 ${h.diff}`).join("  ") : "没有"}`);
  }
  img.delete();
}

async function dry(args: string[], opts: Record<string, string | undefined>) {
  const [app, goal, dir] = args;
  if (!app || !goal || !dir) throw new Error("用法：template dry <app> <goal> <局的目录> [--step 步骤id]");
  const config = await loadConfig(app, goal);
  const scale = config.browser.scale;
  const scripts = await loadScript(goalKnowledgeDir(app, goal), goal);
  const fn = scripts?.get(opts.step ?? config.steps[0].id);
  if (!fn) throw new Error(`没有 ${opts.step ?? config.steps[0].id} 这一步的游戏脚本`);
  const frames = await framesOf([dir]);
  const shot = { width: config.browser.viewport.width * scale, height: config.browser.viewport.height * scale };
  let i = -1;
  let cur: Frame | null = null;
  const nextFrame = async (): Promise<Frame> => {
    i = Math.min(i + 1, frames.length);
    const png = i < frames.length ? await sharp(frames[i]).png().toBuffer() : cur!.png;
    cur = { png, width: shot.width, height: shot.height, view: config.browser.viewport, stable: true, ms: 0, frames: 1, curve: [] };
    return cur;
  };
  const at = () => basename(frames[Math.min(i, frames.length - 1)], ".png");
  const host: Host = {
    scale,
    frame: () => cur!,
    settle: nextFrame,
    grab: nextFrame,
    act: async (a, label, info) => {
      const pos = "x" in a ? `(${a.x * scale},${a.y * scale})` : "";
      console.log(`${at()}  点 ${label} ${pos} ${JSON.stringify(info)}`);
      return { diff: 0.5 };
    },
    ai: async (why) => console.log(`${at()}  交给 AI：${why}`),
    stop: () => (i >= frames.length ? "帧用完了" : null),
    level: () => null,
    wait: async () => {},
    log: (t) => console.log(`${at()}  ${t}`),
    templates: await Templates.load(templatesDir(knowledgeDir(app))),
    guides: await Guides.load(join(knowledgeDir(app), "guides")),
    knowledge: await Knowledge.load(knowledgeDir(app), shot),
  };
  const g = new Game(host);
  try {
    await fn(g);
    console.log("脚本走完了");
  } catch (err) {
    console.log(err instanceof ScriptStop ? `停下：${err.reason}` : `出错：${(err as Error).stack}`);
  }
  if (g.ruleHits.size) console.log(`规则用了几次：${formatRuleHits(g.ruleHits)}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      threshold: { type: "string" },
      region: { type: "string" },
      click: { type: "string" },
      note: { type: "string" },
      names: { type: "string" },
      step: { type: "string" },
    },
  });
  const [cmd, ...rest] = positionals;
  const run = { crop, scan, find, dry }[cmd as "crop" | "scan" | "find" | "dry"];
  if (!run) {
    console.error("用法：template crop|scan|find|dry …（见 src/script/tool.ts 开头）");
    process.exit(1);
  }
  await run(rest, values);
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : `出错：${String(err)}（opencv 的异常是数字）`);
  if (err instanceof Error && !(err.message.startsWith("用法"))) console.error(err.stack);
  process.exit(1);
});
