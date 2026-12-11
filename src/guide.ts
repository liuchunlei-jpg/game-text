/**
 * 引导标识：游戏新手引导里的手指、光圈这类标识，每款游戏长得不一样，存在 autoscripts/<appId>/guides/：
 *
 * - guides.json   每个标识的图标文件、阈值、点击偏移、对应的截图宽度
 * - <id>.png      透明背景的图标（不透明的像素就是标识本身，透明的部分匹配时不比）
 *
 * 运行时在截图上找图标（OpenCV 模板匹配，只比图标不透明的像素，取平方差最小的位置；图标转几个角度一起找，斜着指的手指也认得出），
 * 像素差不超过阈值就算找到，点"图标位置 + 偏移"（偏移是以前在这些画面上实际点的位置，一般是指尖）。
 * 只看截图，不依赖游戏框架。一个图标连续几次点了画面没反应就停用（可能是认错了，或者引导要的不是点击）。
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import sharp from "sharp";

/** 连续几次点了画面没反应就停用这个图标 */
const GUIDE_MAX_NO_CHANGE = 2;

export interface GuideDef {
  id: string;
  /** 程序从 AI 框的标识自动生成的（以前生成知识时自动生成，现在已停用）；没有这个字段的是人工放的，一直保留 */
  auto?: boolean;
  /** 给人看的名字，比如"手指" */
  kind: string;
  file: string;
  /** 每个像素每个通道的平均差（0–255），不超过它算找到（图标不转时） */
  threshold: number;
  /** 图标转了角度时的阈值（转了以后容易和别的东西对上，一般更严）；没有就不转着找 */
  rotatedThreshold?: number;
  /** 点击位置相对图标左上角（截图像素，按 screenWidth）；null 点图标中心 */
  offset: { x: number; y: number } | null;
  /** 生成依据（从哪张截图抠的、正负样本统计），给人看 */
  source?: object;
  stats?: object;
}

export interface GuidesFile {
  /** 图标、阈值、偏移对应的截图宽度；截图宽度不同时先把截图缩放到这个宽度再找 */
  screenWidth: number;
  guides: GuideDef[];
}

export interface GuideHit {
  guide: GuideDef;
  /** 要点的位置（截图像素） */
  x: number;
  y: number;
  /** 像素差 */
  diff: number;
  /** 认出来时图标转了多少度 */
  angle: number;
  /** 这个角度的阈值 */
  limit: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- opencv.js 的类型声明不全，按运行时对象用 */
export type CV = any;
let cvPromise: Promise<CV> | null = null;
/** opencv.js 是 WebAssembly，第一次用到才加载（约 1 秒） */
export function loadCv(): Promise<CV> {
  cvPromise ??= (async () => {
    const m = createRequire(import.meta.url)("@techstark/opencv-js");
    if (m instanceof Promise) return await m;
    if (m.Mat) return m;
    return await new Promise((r) => (m.onRuntimeInitialized = () => r(m)));
  })();
  return cvPromise;
}

/** 透明背景的 RGBA → 模板（RGB）+ 掩码（三通道，不透明的像素 255）；pixels：不透明的像素数 */
export function templateOf(cv: CV, rgba: Uint8Array | Buffer, w: number, h: number): { tpl: any; mask: any; pixels: number } {
  const rgb = new Uint8Array(w * h * 3);
  const mask = new Uint8Array(w * h * 3);
  let pixels = 0;
  for (let i = 0; i < w * h; i++) {
    const on = rgba[i * 4 + 3] >= 128;
    if (on) pixels++;
    for (let c = 0; c < 3; c++) {
      rgb[i * 3 + c] = rgba[i * 4 + c];
      mask[i * 3 + c] = on ? 255 : 0;
    }
  }
  const tpl = new cv.Mat(h, w, cv.CV_8UC3);
  tpl.data.set(rgb);
  const m = new cv.Mat(h, w, cv.CV_8UC3);
  m.data.set(mask);
  return { tpl, mask: m, pixels };
}

/** 搜索时图标转这些角度（度，逆时针为正）：引导手指有时会斜着指 */
export const GUIDE_ANGLES = [0, -15, 15, -30, 30, -45, 45];

/** 一个图标转了某个角度后的模板 */
export interface Variant {
  angle: number;
  tpl: any;
  mask: any;
  pixels: number;
  w: number;
  h: number;
  /** 原图标坐标 → 旋转后模板坐标的仿射矩阵 [a, b, c, d, e, f]：x' = a·x + b·y + c，y' = d·x + e·y + f */
  m: number[];
  /** 缩小一半的模板（粗搜用）；图标太小时为 null */
  half: { tpl: any; mask: any; pixels: number; w: number; h: number } | null;
}

/** 模板和掩码缩小一半 */
function halfOf(cv: CV, t: { tpl: any; mask: any; w: number; h: number }): Variant["half"] {
  const w = Math.round(t.w / 2);
  const h = Math.round(t.h / 2);
  if (w < 8 || h < 8) return null;
  const tpl = new cv.Mat();
  const mask = new cv.Mat();
  cv.resize(t.tpl, tpl, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
  cv.resize(t.mask, mask, new cv.Size(w, h), 0, 0, cv.INTER_NEAREST);
  let pixels = 0;
  for (let i = 0; i < w * h; i++) if (mask.data[i * 3]) pixels++;
  return { tpl, mask, pixels, w, h };
}

/** 图标转成 GUIDE_ANGLES 里的各个角度（画布放大到装得下，转出来的空白处掩码为 0） */
export function variantsOf(cv: CV, t: { tpl: any; mask: any; pixels: number; w: number; h: number }): Variant[] {
  return GUIDE_ANGLES.map((angle) => {
    if (angle === 0) return { angle, tpl: t.tpl, mask: t.mask, pixels: t.pixels, w: t.w, h: t.h, m: [1, 0, 0, 0, 1, 0], half: halfOf(cv, t) };
    const rad = (angle * Math.PI) / 180;
    const [c, s] = [Math.abs(Math.cos(rad)), Math.abs(Math.sin(rad))];
    const w = Math.ceil(t.w * c + t.h * s);
    const h = Math.ceil(t.w * s + t.h * c);
    const M = cv.getRotationMatrix2D(new cv.Point(t.w / 2, t.h / 2), angle, 1);
    M.data64F[2] += w / 2 - t.w / 2;
    M.data64F[5] += h / 2 - t.h / 2;
    const tpl = new cv.Mat();
    const mask = new cv.Mat();
    const size = new cv.Size(w, h);
    cv.warpAffine(t.tpl, tpl, M, size, cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
    cv.warpAffine(t.mask, mask, M, size, cv.INTER_NEAREST, cv.BORDER_CONSTANT, new cv.Scalar());
    // 边上一圈插值时混进了画布外的黑色，不比
    const kernel = cv.Mat.ones(3, 3, cv.CV_8U);
    cv.erode(mask, mask, kernel);
    kernel.delete();
    let pixels = 0;
    for (let i = 0; i < w * h; i++) if (mask.data[i * 3]) pixels++;
    const m = Array.from(M.data64F as Float64Array);
    M.delete();
    return { angle, tpl, mask, pixels, w, h, m, half: halfOf(cv, { tpl, mask, w, h }) };
  });
}

/** 仿射变换一个点 */
export const affine = (m: number[], x: number, y: number) => ({ x: m[0] * x + m[1] * y + m[2], y: m[3] * x + m[4] * y + m[5] });

/** 粗搜后在原图上细搜几个角度 */
const FINE_TOP = 2;
/** 细搜时在粗搜位置周围放出多少像素（原图） */
const FINE_PAD = 6;

/** 模板在图里像素差最小的位置；搜不了（模板比图大）返回 null */
function matchOne(cv: CV, img: any, t: { tpl: any; mask: any; pixels: number; w: number; h: number }): { diff: number; x: number; y: number } | null {
  if (t.w > img.cols || t.h > img.rows || !t.pixels) return null;
  const res = new cv.Mat();
  cv.matchTemplate(img, t.tpl, res, cv.TM_SQDIFF, t.mask);
  const r = cv.minMaxLoc(res);
  res.delete();
  return { diff: Math.sqrt(Math.max(0, r.minVal) / t.pixels / 3), x: r.minLoc.x, y: r.minLoc.y };
}

/**
 * 在图里按各个角度找图标，返回像素差最小的（位置是旋转后模板的左上角）。
 * 先在缩小一半的图上把每个角度粗搜一遍，再在原图上细搜粗搜最像的 FINE_TOP 个角度的附近，快好几倍。
 */
export function searchVariants(
  cv: CV,
  img: any,
  vs: Variant[],
  /** 各角度的阈值：按"像素差 / 阈值"挑最像的；不给就按像素差 */
  limit: (v: Variant) => number = () => 1,
): { diff: number; x: number; y: number; v: Variant } | null {
  const pick = <T extends { diff: number; v: Variant }>(rs: (T | null)[]): T | null => {
    let best: T | null = null;
    for (const r of rs) if (r && (!best || r.diff / limit(r.v) < best.diff / limit(best.v))) best = r;
    return best;
  };
  const full = (v: Variant) => {
    const r = matchOne(cv, img, v);
    return r && { ...r, v };
  };
  if (vs.some((v) => !v.half)) return pick(vs.map(full));
  const small = new cv.Mat();
  cv.resize(img, small, new cv.Size(Math.round(img.cols / 2), Math.round(img.rows / 2)), 0, 0, cv.INTER_AREA);
  const coarse = vs
    .map((v) => {
      const r = matchOne(cv, small, v.half!);
      return r && { ...r, v };
    })
    .filter((r) => r !== null)
    .sort((a, b) => a.diff / limit(a.v) - b.diff / limit(b.v))
    .slice(0, FINE_TOP);
  small.delete();
  return pick(
    coarse.map(({ x, y, v }) => {
      const x0 = Math.max(0, x * 2 - FINE_PAD);
      const y0 = Math.max(0, y * 2 - FINE_PAD);
      const x1 = Math.min(img.cols, x * 2 + v.w + FINE_PAD);
      const y1 = Math.min(img.rows, y * 2 + v.h + FINE_PAD);
      const roi = img.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
      const r = matchOne(cv, roi, v);
      roi.delete();
      return r && { diff: r.diff, x: r.x + x0, y: r.y + y0, v };
    }),
  );
}


interface Loaded {
  def: GuideDef;
  w: number;
  h: number;
  variants: Variant[];
}

export class Guides {
  /** 停用的图标 id */
  readonly off = new Set<string>();
  private readonly noChange = new Map<string, number>();
  /** 本局点过几次 */
  clicks = 0;

  private constructor(
    private readonly cv: CV,
    private readonly screenWidth: number,
    private readonly items: Loaded[],
  ) {}

  /** 没有 guides.json 返回 null */
  static async load(dir: string): Promise<Guides | null> {
    let file: GuidesFile;
    try {
      file = JSON.parse(await readFile(join(dir, "guides.json"), "utf8"));
    } catch {
      return null;
    }
    if (!file.guides?.length) return null;
    const cv = await loadCv();
    const items: Loaded[] = [];
    for (const def of file.guides) {
      const { data, info } = await sharp(join(dir, def.file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const t = { ...templateOf(cv, data, info.width, info.height), w: info.width, h: info.height };
      const vs = variantsOf(cv, t);
      items.push({ def, w: t.w, h: t.h, variants: def.rotatedThreshold === undefined ? vs.filter((v) => v.angle === 0) : vs });
    }
    return new Guides(cv, file.screenWidth, items);
  }

  get names(): string {
    return this.items.map((g) => g.def.kind).join("、");
  }

  /** 还有没停用的图标 */
  get active(): boolean {
    return this.items.some((g) => !this.off.has(g.def.id));
  }

  /** 在截图上找图标，返回最像的那个（像素差相对阈值最小）；都没找到返回 null */
  async find(png: Buffer): Promise<GuideHit | null> {
    const todo = this.items.filter((g) => !this.off.has(g.def.id));
    if (!todo.length) return null;
    const cv = this.cv;
    const img = sharp(png);
    const { width = this.screenWidth } = await img.metadata();
    const k = width / this.screenWidth;
    const { data, info } = await (k === 1 ? img : img.resize({ width: this.screenWidth })).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const im = new cv.Mat(info.height, info.width, cv.CV_8UC3);
    im.data.set(data);
    let best: GuideHit | null = null;
    try {
      for (const g of todo) {
        const lim = (v: Variant) => (v.angle === 0 ? g.def.threshold : g.def.rotatedThreshold!);
        const r = searchVariants(cv, im, g.variants, lim);
        if (!r || !(r.diff <= lim(r.v))) continue;
        if (best && r.diff / lim(r.v) >= best.diff / best.limit) continue;
        // 点击位置（原图标坐标）跟着图标一起转
        const p = affine(r.v.m, g.def.offset?.x ?? g.w / 2, g.def.offset?.y ?? g.h / 2);
        const x = Math.round(Math.min(info.width - 1, Math.max(0, r.x + p.x)) * k);
        const y = Math.round(Math.min(info.height - 1, Math.max(0, r.y + p.y)) * k);
        best = { guide: g.def, x, y, diff: Math.round(r.diff * 10) / 10, angle: r.v.angle, limit: lim(r.v) };
      }
    } finally {
      im.delete();
    }
    return best;
  }

  /** 点完记账：画面没变化累计到上限就停用这个图标，返回 true */
  done(guide: GuideDef, changed: boolean): boolean {
    this.clicks++;
    const n = changed ? 0 : (this.noChange.get(guide.id) ?? 0) + 1;
    this.noChange.set(guide.id, n);
    if (n < GUIDE_MAX_NO_CHANGE) return false;
    this.off.add(guide.id);
    return true;
  }
}
