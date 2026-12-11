/**
 * 画面模板：从录像截图里截下来的一小块（按钮、对话框的继续箭头、盲盒……），脚本用它认画面、找点击位置。
 * 每款游戏一套，存在 knowledge/<appId>/templates/：
 *
 * - templates.json   每个模板的文件、阈值、搜索范围、点击位置、来源
 * - <name>.png       截下来的图（带透明通道时，透明的像素匹配时不比）
 *
 * 匹配：OpenCV 平方差模板匹配，像素差 = 每个像素每个通道的均方根差（0～255），不超过阈值算找到（和引导标识 guide.ts 同一个度量）。
 * 先在缩小一半的图上粗搜，再在原图上细搜候选附近。只看截图，不依赖游戏框架。
 *
 * 模板用 npm run g -- template crop 截、npm run g -- template scan 在录像上标定阈值（src/script/tool.ts）。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { loadCv, templateOf, type CV } from "../guide.js";

export interface TemplateDef {
  name: string;
  file: string;
  /** 同一个东西的另外几张图（动画的不同相位，比如呼吸的光环），哪张像都算 */
  alts?: string[];
  /** 像素差不超过它算找到 */
  threshold: number;
  /** 搜索范围 [x, y, w, h]（截图像素，按 screenWidth）；没有就搜整张图 */
  region?: [number, number, number, number];
  /** 点击位置相对模板左上角；没有就点模板中心 */
  click?: { x: number; y: number };
  /** 模板还按这些比例缩放了一起找（呼吸、缩放动画），比如 [0.85, 0.92, 1.08]；1 总会找 */
  scales?: number[];
  /** 给人看：是什么、怎么用 */
  note?: string;
  /** 从哪张截图截的 */
  source?: { png: string; box: [number, number, number, number] };
  /** 标定结果（tool.ts scan），给人看 */
  stats?: object;
}

export interface TemplatesFile {
  /** 模板、范围、坐标对应的截图宽度 */
  screenWidth: number;
  templates: TemplateDef[];
}

/** 找到的一处 */
export interface Hit {
  name: string;
  /** 模板左上角（截图像素） */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 该点的位置（截图像素） */
  cx: number;
  cy: number;
  diff: number;
}

interface Loaded {
  def: TemplateDef;
  /** 这一份模板的缩放比例 */
  scale: number;
  w: number;
  h: number;
  tpl: any;
  /** 全不透明时为 null（不带掩码匹配，快） */
  mask: any | null;
  pixels: number;
  half: {
    tpl: any;
    mask: any | null;
    pixels: number;
    w: number;
    h: number;
  } | null;
}

/** 粗搜时候选的像素差放宽到阈值的几倍（缩小后细节糊了，差会变大） */
const COARSE_SLACK = 1.6;
/** 细搜时在粗搜位置周围放出多少像素 */
const FINE_PAD = 6;

export const templatesDir = (knowledgeAppDir: string) =>
  join(knowledgeAppDir, "templates");

export async function readTemplatesFile(
  dir: string,
): Promise<TemplatesFile | null> {
  try {
    return JSON.parse(await readFile(join(dir, "templates.json"), "utf8"));
  } catch {
    return null;
  }
}

export class Templates {
  private constructor(
    private readonly cv: CV,
    readonly screenWidth: number,
    /** 每个模板的每张图（file、alts）按 scales 缩放的几份（第一份是 file 的原尺寸） */
    private readonly items: Map<string, Loaded[]>,
  ) {}

  /** 没有 templates.json 返回空的一套 */
  static async load(dir: string): Promise<Templates> {
    const cv = await loadCv();
    const file = await readTemplatesFile(dir);
    const items = new Map<string, Loaded[]>();
    for (const def of file?.templates ?? []) {
      const list: Loaded[] = [];
      for (const file of [def.file, ...(def.alts ?? [])]) {
        const png = sharp(join(dir, file));
        const { width = 0, height = 0 } = await png.metadata();
        for (const scale of [
          1,
          ...(def.scales ?? []).filter((k) => k > 0 && k !== 1),
        ]) {
          const img =
            scale === 1
              ? png.clone()
              : png
                  .clone()
                  .resize(
                    Math.max(1, Math.round(width * scale)),
                    Math.max(1, Math.round(height * scale)),
                    { fit: "fill" },
                  );
          const { data, info } = await img
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
          let opaque = true;
          for (let i = 3; i < data.length; i += 4)
            if (data[i] < 128) opaque = false;
          const t = templateOf(cv, data, info.width, info.height);
          const mask = opaque ? null : t.mask;
          if (opaque) t.mask.delete();
          list.push({
            def,
            scale,
            w: info.width,
            h: info.height,
            tpl: t.tpl,
            mask,
            pixels: t.pixels,
            half: halfOf(cv, t.tpl, mask, info.width, info.height),
          });
        }
      }
      items.set(def.name, list);
    }
    return new Templates(cv, file?.screenWidth ?? 750, items);
  }

  get names(): string[] {
    return [...this.items.keys()];
  }

  has(name: string): boolean {
    return this.items.has(name);
  }

  def(name: string): TemplateDef {
    const t = this.items.get(name);
    if (!t)
      throw new Error(
        `没有模板「${name}」（knowledge/<appId>/templates/templates.json）`,
      );
    return t[0].def;
  }

  /** 截图 → 匹配用的图（按 screenWidth 缩放）；用完 delete() */
  async image(png: Buffer): Promise<Img> {
    const img = sharp(png);
    const { width = this.screenWidth } = await img.metadata();
    const k = width / this.screenWidth;
    const { data, info } = await (
      k === 1 ? img : img.resize({ width: this.screenWidth })
    )
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const mat = new this.cv.Mat(info.height, info.width, this.cv.CV_8UC3);
    mat.data.set(data);
    return new Img(this.cv, mat, k);
  }

  /**
   * 找模板：all 为 false 时只要最像的一处（没找到返回空数组），为 true 时返回所有不重叠的（按从上到下、从左到右）。
   * threshold 覆盖模板自己的阈值（标定时用 Infinity 看最像的一处差多少）。
   */
  search(
    img: Img,
    name: string,
    opts: { all?: boolean; threshold?: number; max?: number } = {},
  ): Hit[] {
    const list = this.items.get(name);
    if (!list)
      throw new Error(
        `没有模板「${name}」（knowledge/<appId>/templates/templates.json）`,
      );
    const max = opts.all ? (opts.max ?? 30) : 1;
    // 各个尺寸都找，同一处留最像的
    const hits: Hit[] = [];
    for (const t of list) {
      for (const h of this.searchOne(
        t,
        img,
        opts.threshold ?? t.def.threshold,
        max,
      )) {
        const dup = hits.findIndex(
          (o) =>
            Math.abs(o.cx - h.cx) < Math.min(o.w, h.w) * 0.6 &&
            Math.abs(o.cy - h.cy) < Math.min(o.h, h.h) * 0.6,
        );
        if (dup < 0) hits.push(h);
        else if (h.diff < hits[dup].diff) hits[dup] = h;
      }
    }
    if (!opts.all) return hits.sort((a, b) => a.diff - b.diff).slice(0, 1);
    return hits
      .sort((a, b) => a.diff - b.diff)
      .slice(0, max)
      .sort((a, b) => a.y - b.y || a.x - b.x);
  }

  /** 一个尺寸的模板：最多 max 处不超过 limit 的 */
  private searchOne(t: Loaded, img: Img, limit: number, max: number): Hit[] {
    const cv = this.cv;
    const [rx, ry, rw, rh] = clipRegion(
      t.def.region,
      img.mat.cols,
      img.mat.rows,
    );
    if (rw < t.w || rh < t.h) return [];
    const roi = img.mat.roi(new cv.Rect(rx, ry, rw, rh));
    const hits: Hit[] = [];
    try {
      // 粗搜：缩小一半；模板太小就直接在原图上搜
      const cands: { x: number; y: number }[] = [];
      if (t.half) {
        const small = new cv.Mat();
        cv.resize(
          roi,
          small,
          new cv.Size(Math.round(rw / 2), Math.round(rh / 2)),
          0,
          0,
          cv.INTER_AREA,
        );
        const res = sqdiff(cv, small, t.half.tpl, t.half.mask);
        small.delete();
        const coarseLimit = Number.isFinite(limit)
          ? limit * COARSE_SLACK
          : Infinity;
        for (const p of minima(cv, res, t.half.w, t.half.h, max * 3)) {
          if (Math.sqrt(Math.max(0, p.v) / t.half.pixels / 3) > coarseLimit)
            break;
          cands.push({ x: p.x * 2, y: p.y * 2 });
        }
        res.delete();
      } else {
        const res = sqdiff(cv, roi, t.tpl, t.mask);
        for (const p of minima(cv, res, t.w, t.h, max)) {
          const diff = Math.sqrt(Math.max(0, p.v) / t.pixels / 3);
          if (diff > limit) break;
          hits.push(this.hit(t, rx + p.x, ry + p.y, diff, img.k));
        }
        res.delete();
      }
      // 细搜：原图上候选周围
      for (const c of cands) {
        const x0 = Math.max(0, c.x - FINE_PAD);
        const y0 = Math.max(0, c.y - FINE_PAD);
        const x1 = Math.min(rw, c.x + t.w + FINE_PAD);
        const y1 = Math.min(rh, c.y + t.h + FINE_PAD);
        if (x1 - x0 < t.w || y1 - y0 < t.h) continue;
        const sub = roi.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
        const res = sqdiff(cv, sub, t.tpl, t.mask);
        sub.delete();
        const r = cv.minMaxLoc(res);
        res.delete();
        const diff = Math.sqrt(Math.max(0, r.minVal) / t.pixels / 3);
        if (diff > limit) continue;
        const h = this.hit(
          t,
          rx + x0 + r.minLoc.x,
          ry + y0 + r.minLoc.y,
          diff,
          img.k,
        );
        // 两个候选细搜到同一处：留更像的
        const dup = hits.findIndex(
          (o) =>
            Math.abs(o.x - h.x) < t.w * img.k * 0.6 &&
            Math.abs(o.y - h.y) < t.h * img.k * 0.6,
        );
        if (dup < 0) hits.push(h);
        else if (h.diff < hits[dup].diff) hits[dup] = h;
      }
    } finally {
      roi.delete();
    }
    return hits;
  }

  private hit(t: Loaded, x: number, y: number, diff: number, k: number): Hit {
    const cx = x + (t.def.click ? t.def.click.x * t.scale : t.w / 2);
    const cy = y + (t.def.click ? t.def.click.y * t.scale : t.h / 2);
    return {
      name: t.def.name,
      x: Math.round(x * k),
      y: Math.round(y * k),
      w: Math.round(t.w * k),
      h: Math.round(t.h * k),
      cx: Math.round(cx * k),
      cy: Math.round(cy * k),
      diff: Math.round(diff * 10) / 10,
    };
  }
}

/** 一张准备好匹配的截图 */
export class Img {
  constructor(
    private readonly cv: CV,
    readonly mat: any,
    /** 截图宽度 / screenWidth：命中坐标乘它换回截图像素 */
    readonly k: number,
  ) {}
  delete(): void {
    this.mat.delete();
  }
}

function clipRegion(
  r: TemplateDef["region"],
  cols: number,
  rows: number,
): [number, number, number, number] {
  if (!r) return [0, 0, cols, rows];
  const x = Math.max(0, Math.min(cols, r[0]));
  const y = Math.max(0, Math.min(rows, r[1]));
  return [
    x,
    y,
    Math.max(0, Math.min(cols - x, r[2])),
    Math.max(0, Math.min(rows - y, r[3])),
  ];
}

function sqdiff(cv: CV, img: any, tpl: any, mask: any | null): any {
  const res = new cv.Mat();
  if (mask) cv.matchTemplate(img, tpl, res, cv.TM_SQDIFF, mask);
  else cv.matchTemplate(img, tpl, res, cv.TM_SQDIFF);
  return res;
}

/** 结果图里从小到大取 n 个局部最小（每取一个，把它周围一个模板大小的范围抹掉） */
function minima(
  cv: CV,
  res: any,
  w: number,
  h: number,
  n: number,
): { x: number; y: number; v: number }[] {
  const out: { x: number; y: number; v: number }[] = [];
  for (let i = 0; i < n; i++) {
    const r = cv.minMaxLoc(res);
    if (!Number.isFinite(r.minVal) || r.minVal >= 1e29) break;
    out.push({ x: r.minLoc.x, y: r.minLoc.y, v: r.minVal });
    if (i + 1 < n) {
      const x0 = Math.max(0, r.minLoc.x - Math.floor(w / 2));
      const y0 = Math.max(0, r.minLoc.y - Math.floor(h / 2));
      cv.rectangle(
        res,
        new cv.Point(x0, y0),
        new cv.Point(
          r.minLoc.x + Math.floor(w / 2),
          r.minLoc.y + Math.floor(h / 2),
        ),
        new cv.Scalar(1e30),
        -1,
      );
    }
  }
  return out;
}

function halfOf(
  cv: CV,
  tpl: any,
  mask: any | null,
  w: number,
  h: number,
): Loaded["half"] {
  const hw = Math.round(w / 2);
  const hh = Math.round(h / 2);
  if (hw < 8 || hh < 8) return null;
  const t = new cv.Mat();
  cv.resize(tpl, t, new cv.Size(hw, hh), 0, 0, cv.INTER_AREA);
  let m: any | null = null;
  let pixels = hw * hh;
  if (mask) {
    m = new cv.Mat();
    cv.resize(mask, m, new cv.Size(hw, hh), 0, 0, cv.INTER_NEAREST);
    pixels = 0;
    for (let i = 0; i < hw * hh; i++) if (m.data[i * 3]) pixels++;
  }
  return { tpl: t, mask: m, pixels, w: hw, h: hh };
}
