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

// ───────────── 一个模板在一批帧上的差（截完、改完参数后自动看，省得一帧一帧 find） ─────────────

export interface SurveyFrame {
  /** 「局目录名/NNNN」 */
  id: string;
  png: string;
  /** 这一帧是什么画面（有 plan 的演示帧才知道），给模型看 */
  label?: string;
}

export interface SurveyHit {
  id: string;
  label?: string;
  /** 最像的一处的像素差（不受阈值限制）；比不了是 Infinity */
  diff: number;
  /** 最像的一处的模板左上角 */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 模板在每一帧上最像的一处差多少（不受阈值限制），帧的顺序不变 */
export async function surveyTemplate(app: string, name: string, frames: SurveyFrame[]): Promise<SurveyHit[]> {
  const t = await Templates.load(templatesDir(autoScriptDir(app)));
  if (!t.has(name)) throw new Error(`没有模板「${name}」`);
  const out: SurveyHit[] = [];
  // 解码并发做（sharp 自己多线程），匹配是单线程的 opencv.js
  const BATCH = 16;
  for (let i = 0; i < frames.length; i += BATCH) {
    const batch = frames.slice(i, i + BATCH);
    const bufs = await Promise.all(batch.map((f) => sharp(f.png).png({ compressionLevel: 0 }).toBuffer().catch(() => null)));
    for (const [k, f] of batch.entries()) {
      const buf = bufs[k];
      if (!buf) continue;
      const img = await t.image(buf);
      try {
        const best = t.search(img, name, { threshold: Infinity })[0];
        out.push({ id: f.id, label: f.label, diff: best?.diff ?? Infinity, x: best?.x ?? 0, y: best?.y ?? 0, w: best?.w ?? 0, h: best?.h ?? 0 });
      } finally {
        img.delete();
      }
    }
  }
  return out;
}

/**
 * 应该认出的最大差 lo、不该认出的最小差 hi 之间取阈值：默认的 20 落在中间偏安全的位置就用 20，
 * 否则取中点，但不比 lo 高出太多（真跑时的画面只会比演示多，阈值越松越容易错认）。分不开返回 null。
 */
export function pickThreshold(lo: number, hi: number): number | null {
  if (!(lo < hi)) return null;
  const mid = (lo + hi) / 2;
  const t = lo + 6 <= 20 && 20 < hi - 4 ? 20 : Math.min(mid, lo + 10);
  return Math.max(1, Math.round(t * 10) / 10);
}

/** 帧号压成区间：「局/0052–0056、0060」；同一局的写在一起 */
export function frameRanges(ids: string[]): string {
  const byRun = new Map<string, number[]>();
  for (const id of ids) {
    const [run, n] = id.split("/");
    byRun.set(run, [...(byRun.get(run) ?? []), Number(n)]);
  }
  const pad = (n: number) => String(n).padStart(4, "0");
  return [...byRun]
    .map(([run, ns]) => {
      ns.sort((a, b) => a - b);
      const parts: string[] = [];
      for (let i = 0; i < ns.length; ) {
        let j = i;
        while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j += 1;
        parts.push(j > i ? `${pad(ns[i])}–${pad(ns[j])}` : pad(ns[i]));
        i = j + 1;
      }
      return `${run}/${parts.join("、")}`;
    })
    .join("；");
}

const d1 = (n: number) => (Number.isFinite(n) ? String(Math.round(n * 10) / 10) : "比不了");

/** 没有标注时怎么看一个模板的差：认出了哪些帧、没认出里最像的几帧 */
export function formatSurvey(hits: SurveyHit[], threshold: number, opts: { near?: number } = {}): string {
  const inside = hits.filter((h) => h.diff <= threshold);
  const outside = hits.filter((h) => h.diff > threshold).sort((a, b) => a.diff - b.diff);
  const lines: string[] = [];
  const labels = (list: SurveyHit[]) => {
    const names = [...new Set(list.flatMap((h) => (h.label ? [h.label] : [])))];
    return names.length ? `（画面：${names.join("、")}）` : "";
  };
  lines.push(
    inside.length
      ? `阈值 ${threshold} 内认出 ${inside.length}/${hits.length} 帧，最大差 ${d1(Math.max(...inside.map((h) => h.diff)))}：${frameRanges(inside.map((h) => h.id))}${labels(inside)}`
      : `阈值 ${threshold} 内一帧都没认出（共 ${hits.length} 帧）`,
  );
  if (outside.length)
    lines.push(
      `没认出里最像的：${outside
        .slice(0, opts.near ?? 6)
        .map((h) => `${h.id}${h.label ? `「${h.label}」` : ""} 差 ${d1(h.diff)}`)
        .join("，")}`,
    );
  return lines.join("\n");
}

/**
 * 没有标注时按差的分布猜阈值：从必须认出的最大差 lo（和 20 以内的那一堆）往上一帧一帧走，遇到第一个 ≥ 8 的间隔停下。
 * 间隔 ≥ 12 才算分得开，返回间隔两头（下面那一堆的最大差、上面最近的差）；8～12 之间说不准，返回 null。
 */
export function surveyGap(hits: SurveyHit[], lo: number): { lo: number; hi: number } | null {
  // 默认阈值 20 以内的都当成同一堆（截的那一帧自己是 0，和别的相位差十来个点很正常）
  const start = Math.max(lo, ...hits.map((h) => h.diff).filter((d) => d <= 20));
  const ds = hits.map((h) => h.diff).filter((d) => d > start).sort((a, b) => a - b);
  let prev = start;
  for (const d of ds) {
    if (d - prev >= 8) return d - prev >= 12 ? { lo: prev, hi: d } : null;
    prev = d;
  }
  // 往上再没有别的帧：都认出了
  return { lo: prev, hi: Infinity };
}

// ───────────── 模板参数合不合理（验收用）：防止用"废掉"模板的办法过检查 ─────────────

/** 阈值低于它等于永远认不出，高于它等于什么都认得出 */
export const THRESHOLD_MIN = 3;
export const THRESHOLD_MAX = 60;

/**
 * 这些模板的参数有没有明显不合理的：阈值太小 / 太大、搜索范围比模板还小（永远认不出）。
 * only 给了就只查这些名字（train 只查这次改过的、author 只查 plan 用到的）。
 */
export async function templateProblems(app: string, only?: (def: TemplateDef) => boolean): Promise<string[]> {
  const { dir, file } = await load(app);
  const out: string[] = [];
  for (const d of file?.templates ?? []) {
    if (only && !only(d)) continue;
    if (d.threshold < THRESHOLD_MIN) out.push(`${d.name}：阈值 ${d.threshold} 太小（< ${THRESHOLD_MIN}），等于永远认不出。不用这个模板就删掉（remove_template）或者别引用它，别把阈值调小来"废掉"`);
    if (d.threshold > THRESHOLD_MAX) out.push(`${d.name}：阈值 ${d.threshold} 太大（> ${THRESHOLD_MAX}），差这么多都算认出，什么画面都会对上。换一块更稳定的重截，或者加 alts`);
    if (d.region) {
      const meta = await sharp(join(dir, d.file)).metadata().catch(() => null);
      const [, , rw, rh] = d.region;
      if (meta && (rw < (meta.width ?? 0) || rh < (meta.height ?? 0)))
        out.push(`${d.name}：搜索范围 ${rw}×${rh} 比模板（${meta.width}×${meta.height}）还小，永远认不出。region 要比模板大一圈`);
    }
  }
  return out;
}
