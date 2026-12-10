/**
 * 引导标识：游戏新手引导里的手指、光圈这类标识，每款游戏长得不一样，存在 knowledge/<appId>/guides/：
 *
 * - guides.json   每个标识的图标文件、阈值、点击偏移、对应的截图宽度
 * - <id>.png      透明背景的图标（不透明的像素就是标识本身，透明的部分匹配时不比）
 *
 * 运行时在截图上找图标（OpenCV 模板匹配，只比图标不透明的像素，取平方差最小的位置），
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
  /** 程序从 AI 框的标识自动生成的（每次生成知识时重新生成）；没有这个字段的是人工放的，一直保留 */
  auto?: boolean;
  /** 给人看的名字，比如"手指" */
  kind: string;
  file: string;
  /** 每个像素每个通道的平均差（0–255），不超过它算找到 */
  threshold: number;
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

interface Loaded {
  def: GuideDef;
  tpl: any;
  mask: any;
  pixels: number;
  w: number;
  h: number;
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
      items.push({ def, ...templateOf(cv, data, info.width, info.height), w: info.width, h: info.height });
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
        if (g.w > info.width || g.h > info.height) continue;
        const res = new cv.Mat();
        cv.matchTemplate(im, g.tpl, res, cv.TM_SQDIFF, g.mask);
        const r = cv.minMaxLoc(res);
        res.delete();
        const diff = Math.sqrt(Math.max(0, r.minVal) / g.pixels / 3);
        if (!(diff <= g.def.threshold)) continue;
        if (best && diff / g.def.threshold >= best.diff / best.guide.threshold) continue;
        const ox = g.def.offset?.x ?? g.w / 2;
        const oy = g.def.offset?.y ?? g.h / 2;
        const x = Math.round(Math.min(info.width - 1, Math.max(0, r.minLoc.x + ox)) * k);
        const y = Math.round(Math.min(info.height - 1, Math.max(0, r.minLoc.y + oy)) * k);
        best = { guide: g.def, x, y, diff: Math.round(diff * 10) / 10 };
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
