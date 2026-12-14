/**
 * 候选框：程序先算出"这个画面上哪几块适合当模板"，画上编号，模型只选编号，不用自己报像素坐标。
 *
 * 看图的模型读坐标不准（截偏、截到会动的东西），一个模板要重截好几次。适合当模板的一块其实能算出来：
 *   - 稳：这个画面的几帧上，这一块都一样（不是动画、数字、人物）
 *   - 有内容：不是一片纯色（有字、有边、有图标）
 *   - 认得出：别的画面的帧上，同一个位置长得不一样
 *
 * 做法：把截图切成 CELL×CELL 的小格，逐帧算每格和参考帧的均方差，再用几种大小的窗口在格子上滑，
 * 给每个窗口算"别的画面里最像的那一帧差多少"（越大越好认）。认得出的窗口很多，再按"像不像一个独立的东西"排
 * （里面有内容、外面一圈干净：按钮、标题、图标），并且把画面分成几区、每区只出一个，让候选散开。
 * 这是按"同一个位置"比的，比模板匹配（会在搜索范围里找最像的一处）乐观一点；选中后照常由 crop_template 用真的匹配量一遍。
 */
import sharp from "sharp";

/** 小格的边长（截图像素） */
const CELL = 10;
/** 这个画面的几帧之间，一格的均方根差不超过它算"稳" */
const STABLE_RMS = 6;
/** 一格里亮度的标准差低于它算"一片纯色" */
const FLAT_STD = 8;
/** 别的画面里最像的一帧至少差这么多，才算认得出 */
const MIN_DISTINCT = 28;
/** 窗口大小（格）：宽×高，从小按钮到标题条 */
const WINDOWS: [number, number][] = [
  [8, 5],
  [12, 5],
  [16, 6],
  [22, 6],
  [28, 8],
  [10, 10],
  [14, 10],
  [20, 12],
  [32, 10],
];
/** 窗口里至少这么大比例的格子有内容 */
const MIN_TEXTURED = 0.5;
/** 窗口外面这么宽的一圈（格）用来看"是不是一个独立的东西"：里面有内容、外面一圈干净，多半是按钮、标题、图标 */
const RING = 2;
/** 画面分成这么多区，每区最多出一个候选：候选要散开，标题、按钮、面板角上都有得选 */
const ZONES: [number, number] = [3, 5];

export interface Candidate {
  /** 编号，从 1 开始 */
  n: number;
  /** [x, y, 宽, 高]（截图像素） */
  box: [number, number, number, number];
  /** 别的画面里最像的一帧，同一个位置差多少（越大越好认）；没有别的帧是 null */
  distinct: number | null;
  /** 最像的那一帧是什么画面 */
  nearest?: string;
}

export interface CandidateSet {
  /** 参考帧（候选框是从它上面截） */
  png: string;
  candidates: Candidate[];
  /** 参考帧上画了编号框的图（PNG） */
  image: Buffer;
  /** 用了几帧判断"稳"（只有 1 帧时判断不了） */
  sameFrames: number;
}

interface Raw {
  data: Buffer;
  w: number;
  h: number;
}

async function raw(png: string, w?: number, h?: number): Promise<Raw> {
  let img = sharp(png).removeAlpha();
  if (w && h) img = img.resize(w, h, { fit: "fill" });
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

/** 每格和参考帧的均方差（三个通道一起算） */
function cellMse(ref: Raw, other: Raw, cols: number, rows: number): Float32Array {
  const out = new Float32Array(cols * rows);
  const { w } = ref;
  for (let cy = 0; cy < rows; cy++)
    for (let cx = 0; cx < cols; cx++) {
      let sum = 0;
      for (let y = cy * CELL; y < (cy + 1) * CELL; y++) {
        let p = (y * w + cx * CELL) * 3;
        for (let x = 0; x < CELL * 3; x++, p++) {
          const d = ref.data[p] - other.data[p];
          sum += d * d;
        }
      }
      out[cy * cols + cx] = sum / (CELL * CELL * 3);
    }
  return out;
}

/** 每格亮度的标准差 */
function cellStd(ref: Raw, cols: number, rows: number): Float32Array {
  const out = new Float32Array(cols * rows);
  const { w } = ref;
  for (let cy = 0; cy < rows; cy++)
    for (let cx = 0; cx < cols; cx++) {
      let s = 0;
      let s2 = 0;
      for (let y = cy * CELL; y < (cy + 1) * CELL; y++) {
        let p = (y * w + cx * CELL) * 3;
        for (let x = 0; x < CELL; x++, p += 3) {
          const l = (ref.data[p] * 299 + ref.data[p + 1] * 587 + ref.data[p + 2] * 114) / 1000;
          s += l;
          s2 += l * l;
        }
      }
      const n = CELL * CELL;
      out[cy * cols + cx] = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
    }
  return out;
}

/** 积分图：sum(x0..x1, y0..y1) 用四次查表 */
function integral(v: ArrayLike<number>, cols: number, rows: number): Float64Array {
  const t = new Float64Array((cols + 1) * (rows + 1));
  for (let y = 0; y < rows; y++) {
    let row = 0;
    for (let x = 0; x < cols; x++) {
      row += v[y * cols + x];
      t[(y + 1) * (cols + 1) + x + 1] = t[y * (cols + 1) + x + 1] + row;
    }
  }
  return t;
}
const boxSum = (t: Float64Array, cols: number, x: number, y: number, w: number, h: number) =>
  t[(y + h) * (cols + 1) + x + w] - t[y * (cols + 1) + x + w] - t[(y + h) * (cols + 1) + x] + t[y * (cols + 1) + x];

/**
 * same：这个画面的帧（第一帧是参考帧，候选框从它上面截）；others：别的画面的帧（label 是画面名）。
 * max：最多给几个候选。
 */
export async function findCandidates(same: string[], others: { png: string; label?: string }[], max = 10): Promise<CandidateSet> {
  const ref = await raw(same[0]);
  const cols = Math.floor(ref.w / CELL);
  const rows = Math.floor(ref.h / CELL);
  const load = (p: string) => raw(p, ref.w, ref.h).catch(() => null);

  // 稳：这个画面别的帧上每格的最大差
  const unstable = new Uint8Array(cols * rows);
  for (const p of same.slice(1)) {
    const f = await load(p);
    if (!f) continue;
    const m = cellMse(ref, f, cols, rows);
    for (let i = 0; i < m.length; i++) if (m[i] > STABLE_RMS * STABLE_RMS) unstable[i] = 1;
  }
  const std = cellStd(ref, cols, rows);
  const textured = new Uint8Array(cols * rows);
  for (let i = 0; i < std.length; i++) textured[i] = std[i] >= FLAT_STD ? 1 : 0;
  const tUnstable = integral(unstable, cols, rows);
  const tTextured = integral(textured, cols, rows);
  const tStd = integral(std, cols, rows);

  // 别的画面：每帧一张积分图
  const neg: { t: Float64Array; label?: string }[] = [];
  const BATCH = 8;
  for (let i = 0; i < others.length; i += BATCH) {
    const batch = others.slice(i, i + BATCH);
    const frames = await Promise.all(batch.map((o) => load(o.png)));
    for (const [k, f] of frames.entries()) if (f) neg.push({ t: integral(cellMse(ref, f, cols, rows), cols, rows), label: batch[k].label });
  }

  interface Win {
    x: number;
    y: number;
    w: number;
    h: number;
    distinct: number | null;
    nearest?: string;
    score: number;
  }
  const wins: Win[] = [];
  for (const [w, h] of WINDOWS)
    for (let y = 0; y + h <= rows; y++)
      for (let x = 0; x + w <= cols; x++) {
        if (boxSum(tUnstable, cols, x, y, w, h) > 0) continue;
        const tex = boxSum(tTextured, cols, x, y, w, h) / (w * h);
        if (tex < MIN_TEXTURED) continue;
        let distinct: number | null = null;
        let nearest: string | undefined;
        for (const n of neg) {
          const d = Math.sqrt(boxSum(n.t, cols, x, y, w, h) / (w * h));
          if (distinct === null || d < distinct) {
            distinct = d;
            nearest = n.label;
          }
        }
        if (distinct !== null && distinct < MIN_DISTINCT) continue;
        // 像不像一个独立的东西：里面的内容比外面一圈多多少
        const x0 = Math.max(0, x - RING);
        const y0 = Math.max(0, y - RING);
        const x1 = Math.min(cols, x + w + RING);
        const y1 = Math.min(rows, y + h + RING);
        const inner = boxSum(tStd, cols, x, y, w, h);
        const ringArea = (x1 - x0) * (y1 - y0) - w * h;
        const ring = ringArea > 0 ? (boxSum(tStd, cols, x0, y0, x1 - x0, y1 - y0) - inner) / ringArea : 0;
        const object = inner / (w * h) - ring;
        // 认得出是门槛（过了 60 就不再加分）；主要按"独立的东西"排
        const score = Math.min(distinct ?? 60, 60) / 3 + object + tex * 5;
        wins.push({ x, y, w, h, distinct, nearest, score });
      }
  wins.sort((a, b) => b.score - a.score);

  // 每区最多一个（按窗口中心分区），互相重叠超过小的那个的 20% 也不要
  const picked: Win[] = [];
  const zones = new Set<number>();
  for (const c of wins) {
    if (picked.length >= max) break;
    const zone = Math.min(ZONES[0] - 1, Math.floor(((c.x + c.w / 2) / cols) * ZONES[0])) + ZONES[0] * Math.min(ZONES[1] - 1, Math.floor(((c.y + c.h / 2) / rows) * ZONES[1]));
    if (zones.has(zone)) continue;
    const clash = picked.some((p) => {
      const ox = Math.max(0, Math.min(p.x + p.w, c.x + c.w) - Math.max(p.x, c.x));
      const oy = Math.max(0, Math.min(p.y + p.h, c.y + c.h) - Math.max(p.y, c.y));
      return ox * oy > 0.2 * Math.min(p.w * p.h, c.w * c.h);
    });
    if (clash) continue;
    zones.add(zone);
    picked.push(c);
  }
  // 编号按从上到下、从左到右，好在图上找
  picked.sort((a, b) => a.y - b.y || a.x - b.x);
  const candidates: Candidate[] = picked.map((p, i) => ({
    n: i + 1,
    box: [p.x * CELL, p.y * CELL, p.w * CELL, p.h * CELL],
    distinct: p.distinct === null ? null : Math.round(p.distinct * 10) / 10,
    nearest: p.nearest,
  }));
  return { png: same[0], candidates, image: await draw(same[0], ref.w, ref.h, candidates), sameFrames: same.length };
}

const COLORS = ["#ff3030", "#00d0ff", "#ffd000", "#40ff40", "#ff60ff", "#ff9020", "#a0a0ff", "#ffffff"];

async function draw(png: string, W: number, H: number, list: Candidate[]): Promise<Buffer> {
  const parts = list.map((c) => {
    const [x, y, w, h] = c.box;
    const color = COLORS[(c.n - 1) % COLORS.length];
    // 编号写在框的左上角外面（放不下就写在里面）
    const ly = y >= 30 ? y - 4 : y + 26;
    return (
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#000" stroke-width="6"/>` +
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${color}" stroke-width="3"/>` +
      `<text x="${x + 2}" y="${ly}" font-size="30" font-weight="bold" font-family="Helvetica, Arial, sans-serif" fill="${color}" stroke="#000" stroke-width="5" paint-order="stroke">${c.n}</text>`
    );
  });
  return sharp(png)
    .composite([{ input: Buffer.from(`<svg width="${W}" height="${H}">${parts.join("")}</svg>`), top: 0, left: 0 }])
    .png()
    .toBuffer();
}

/** 候选框的文字清单（和图一起给模型） */
export function formatCandidates(set: CandidateSet): string {
  if (!set.candidates.length) return "程序没找到合适的候选框（这个画面上稳定又和别的画面不一样的块太少）：自己用 box 截。";
  return (
    set.candidates
      .map((c) => `${c.n}. [${c.box.join(", ")}]${c.distinct === null ? "" : `，别的画面同一位置最少差 ${c.distinct}${c.nearest ? `（最像「${c.nearest}」）` : ""}`}`)
      .join("\n") +
    (set.sameFrames < 2 ? "\n（这个画面只有 1 帧，程序判断不了哪些东西会动：别选人物、数字、动画上的框）" : "")
  );
}
