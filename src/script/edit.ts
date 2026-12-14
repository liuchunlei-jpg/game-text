/**
 * 改画面模板：截、改参数、删、在截图上找。命令行（template crop / find，tool.ts）和 author 的工具共用。
 * 模板存在 autoscripts/<app>/templates/（templates.json + <name>.png），坐标都是截图像素。
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import sharp from "sharp";
import { autoScriptDir, ROOT_DIR } from "../paths.js";
import { readTemplatesFile, Templates, templatesDir, type TemplateDef, type TemplatesFile } from "./templates.js";

/** 模板名：小写字母、数字、- */
export const TEMPLATE_NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface TemplateParams {
  threshold?: number;
  region?: [number, number, number, number];
  click?: { x: number; y: number };
  note?: string;
}

async function load(app: string): Promise<{ dir: string; file: TemplatesFile | null }> {
  const dir = templatesDir(autoScriptDir(app));
  return { dir, file: await readTemplatesFile(dir) };
}

async function save(dir: string, file: TemplatesFile): Promise<void> {
  await writeFile(join(dir, "templates.json"), JSON.stringify(file, null, 1));
}

/** 从截图上截一块存成模板（同名覆盖；没给的参数沿用旧的）。返回模板定义和截下来的 png */
export async function cropTemplate(
  app: string,
  name: string,
  png: string,
  box: [number, number, number, number],
  params: TemplateParams = {},
): Promise<{ def: TemplateDef; png: Buffer }> {
  if (!TEMPLATE_NAME.test(name)) throw new Error(`模板名「${name}」只能用小写字母、数字和 -`);
  const [x, y, w, h] = box.map(Math.round) as [number, number, number, number];
  const { dir, file: old } = await load(app);
  await mkdir(dir, { recursive: true });
  const meta = await sharp(png).metadata();
  const file: TemplatesFile = old ?? { screenWidth: meta.width ?? 750, templates: [] };
  if (meta.width !== file.screenWidth) throw new Error(`截图宽 ${meta.width}，模板按 ${file.screenWidth} 存，先缩放截图`);
  if (w < 4 || h < 4) throw new Error(`框太小：${w}×${h}`);
  if (x < 0 || y < 0 || x + w > (meta.width ?? 0) || y + h > (meta.height ?? 0)) throw new Error(`框 [${x}, ${y}, ${w}, ${h}] 超出截图（${meta.width}×${meta.height}）`);
  const cut = await sharp(png).extract({ left: x, top: y, width: w, height: h }).png().toBuffer();
  await writeFile(join(dir, `${name}.png`), cut);
  const prev = file.templates.find((t) => t.name === name);
  const def: TemplateDef = {
    name,
    file: `${name}.png`,
    threshold: params.threshold ?? prev?.threshold ?? 20,
    ...((params.region ?? prev?.region) ? { region: params.region ?? prev!.region } : {}),
    ...((params.click ?? prev?.click) ? { click: params.click ?? prev!.click } : {}),
    ...((params.note ?? prev?.note) ? { note: params.note ?? prev!.note } : {}),
    source: { png: relative(ROOT_DIR, resolve(png)), box: [x, y, w, h] },
  };
  file.templates = [...file.templates.filter((t) => t.name !== name), def];
  await save(dir, file);
  return { def, png: cut };
}

/** 改模板的参数（不重截）；region、click 传 null 表示去掉 */
export async function setTemplate(
  app: string,
  name: string,
  params: { threshold?: number; region?: [number, number, number, number] | null; click?: { x: number; y: number } | null; note?: string },
): Promise<TemplateDef> {
  const { dir, file } = await load(app);
  const def = file?.templates.find((t) => t.name === name);
  if (!file || !def) throw new Error(`没有模板「${name}」`);
  if (params.threshold !== undefined) def.threshold = params.threshold;
  if (params.region === null) delete def.region;
  else if (params.region) def.region = params.region;
  if (params.click === null) delete def.click;
  else if (params.click) def.click = params.click;
  if (params.note !== undefined) def.note = params.note;
  await save(dir, file);
  return def;
}

/**
 * 从截图上截一块，加成模板的另一张图（alts：动画的另一个相位，比如呼吸的光环）。阈值、搜索范围、点击位置不变。
 * 不给 box 就截这个模板在这张图上最像的那一处（同样大小）。返回新图的文件名、截下来的 png 和用的框。
 */
export async function addAlt(
  app: string,
  name: string,
  png: string,
  box?: [number, number, number, number],
): Promise<{ def: TemplateDef; file: string; png: Buffer; box: [number, number, number, number] }> {
  const { dir, file } = await load(app);
  const def = file?.templates.find((t) => t.name === name);
  if (!file || !def) throw new Error(`没有模板「${name}」`);
  if (!box) {
    const t = await Templates.load(dir);
    const img = await t.image(await sharp(png).png().toBuffer());
    try {
      const best = t.search(img, name, { threshold: Infinity })[0];
      if (!best) throw new Error(`「${name}」在这张图上一处都比不了（搜索范围超出截图？）`);
      const base = await sharp(join(dir, def.file)).metadata();
      // 缩放过的命中按原图大小截，中心不变
      const w = base.width ?? best.w;
      const h = base.height ?? best.h;
      box = [Math.round(best.x + best.w / 2 - w / 2), Math.round(best.y + best.h / 2 - h / 2), w, h];
    } finally {
      img.delete();
    }
  }
  const meta = await sharp(png).metadata();
  const [x, y, w, h] = box.map(Math.round) as [number, number, number, number];
  if (x < 0 || y < 0 || x + w > (meta.width ?? 0) || y + h > (meta.height ?? 0)) throw new Error(`框 [${x}, ${y}, ${w}, ${h}] 超出截图（${meta.width}×${meta.height}）`);
  const cut = await sharp(png).extract({ left: x, top: y, width: w, height: h }).png().toBuffer();
  const used = new Set([def.file, ...(def.alts ?? [])]);
  let k = 1;
  while (used.has(`${name}-alt${k}.png`)) k += 1;
  const altFile = `${name}-alt${k}.png`;
  await writeFile(join(dir, altFile), cut);
  def.alts = [...(def.alts ?? []), altFile];
  await save(dir, file);
  return { def, file: altFile, png: cut, box: [x, y, w, h] };
}

export async function removeTemplate(app: string, name: string): Promise<void> {
  const { dir, file } = await load(app);
  const def = file?.templates.find((t) => t.name === name);
  if (!file || !def) throw new Error(`没有模板「${name}」`);
  file.templates = file.templates.filter((t) => t.name !== name);
  await save(dir, file);
  for (const f of [def.file, ...(def.alts ?? [])]) await rm(join(dir, f), { force: true });
}

export async function listTemplates(app: string): Promise<TemplateDef[]> {
  return (await load(app)).file?.templates ?? [];
}

/** 一张截图上每个模板所有找到的位置，一个模板一行 */
export async function findText(app: string, png: string, names?: string[]): Promise<string> {
  const t = await Templates.load(templatesDir(autoScriptDir(app)));
  const img = await t.image(await sharp(png).png().toBuffer());
  const lines: string[] = [];
  try {
    for (const n of names ?? t.names) {
      const hits = t.search(img, n, { all: true });
      const best = hits.length ? null : t.search(img, n, { threshold: Infinity })[0];
      lines.push(
        `${n}（阈值 ${t.def(n).threshold}）：${hits.length ? hits.map((h) => `(${h.cx},${h.cy}) 差 ${h.diff} 框 [${h.x}, ${h.y}, ${h.w}, ${h.h}]`).join("  ") : `没有${best ? `（最像的一处 (${best.cx},${best.cy}) 差 ${best.diff}）` : ""}`}`,
      );
    }
  } finally {
    img.delete();
  }
  return lines.join("\n");
}
