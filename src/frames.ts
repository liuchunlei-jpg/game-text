import type { Page } from "playwright";
import sharp from "sharp";

export interface StableOptions {
  /** 每隔多久截一张（ms） */
  intervalMs: number;
  /** 最多等多久（ms），超时就用最后一帧 */
  maxMs: number;
  /** 变化像素占比低于它算"没动"（0～1） */
  threshold: number;
  /** 缩略图上灰度差超过它的像素才算"变化"（0～255） */
  pixelDelta: number;
  /** 连续多少次"没动"才算稳定 */
  needed: number;
  /** 再和几帧之前比一次，抓住慢速淡入 */
  farLag: number;
  /** 缩略图是原图的几分之一 */
  shrink: number;
}

export const DEFAULT_STABLE: StableOptions = {
  intervalMs: 250,
  // 画面一直在动（战斗、引导的波纹动画）时最多等这么久；8 秒、4 秒都太拖节奏
  maxMs: 3000,
  // 实测：战斗画面待机时每帧有 0.6%～2.0% 的像素在变，界面切换是 80% 以上
  threshold: 0.03,
  pixelDelta: 20,
  needed: 2,
  farLag: 3,
  shrink: 4,
};

export interface CurvePoint {
  /** 从开始等待算起的毫秒数 */
  t: number;
  /** 和上一帧比，变化像素占比 */
  adj: number;
  /** 和 farLag 帧之前比，变化像素占比；帧数不够时为 null */
  far: number | null;
}

export interface Frame {
  png: Buffer;
  /** 截图的像素尺寸（= 视口 × scale） */
  width: number;
  height: number;
  /** 视口的 CSS 尺寸；缩略图按它算，帧差阈值不受 scale 影响 */
  view: { width: number; height: number };
  /** false 表示等到超时画面仍在动（战斗、动画等） */
  stable: boolean;
  ms: number;
  frames: number;
  curve: CurvePoint[];
}

async function thumb(png: Buffer, width: number, height: number, shrink: number): Promise<Buffer> {
  return sharp(png)
    .resize(Math.max(1, Math.round(width / shrink)), Math.max(1, Math.round(height / shrink)), { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer();
}

function changedRatio(a: Buffer, b: Buffer, pixelDelta: number): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > pixelDelta) n++;
  return n / a.length;
}

/** 等画面稳定后返回最后一帧截图，附带每帧的变化曲线（用来调阈值）。 */
export async function waitStable(page: Page, opts: Partial<StableOptions> = {}): Promise<Frame> {
  const o = { ...DEFAULT_STABLE, ...opts };
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  const t0 = Date.now();
  const smalls: Buffer[] = [];
  const curve: CurvePoint[] = [];
  let calm = 0;

  for (;;) {
    const shotAt = Date.now();
    const png = await page.screenshot();
    const small = await thumb(png, width, height, o.shrink);

    if (smalls.length > 0) {
      const adj = changedRatio(small, smalls[smalls.length - 1], o.pixelDelta);
      const far = smalls.length >= o.farLag ? changedRatio(small, smalls[smalls.length - o.farLag], o.pixelDelta) : null;
      curve.push({ t: shotAt - t0, adj: round4(adj), far: far === null ? null : round4(far) });
      calm = adj < o.threshold && (far === null || far < o.threshold) ? calm + 1 : 0;
    }
    smalls.push(small);
    if (smalls.length > o.farLag) smalls.shift();

    const ms = Date.now() - t0;
    const done = calm >= o.needed;
    if (done || ms >= o.maxMs) {
      const meta = await sharp(png).metadata();
      return {
        png,
        width: meta.width ?? width,
        height: meta.height ?? height,
        view: { width, height },
        stable: done,
        ms,
        frames: curve.length + 1,
        curve,
      };
    }
    const rest = o.intervalMs - (Date.now() - shotAt);
    if (rest > 0) await page.waitForTimeout(rest);
  }
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}

function escapeXml(s: string): string {
  return s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);
}

/** 决策标注图：蓝色编号点 = 模型认出的元素（编号对应 elements 下标），红圈 = 要执行的动作。 */
export async function drawDecision(
  png: Buffer,
  width: number,
  height: number,
  elements: { x: number; y: number }[],
  action: { type: string; x: number | null; y: number | null; toX: number | null; toY: number | null },
): Promise<Buffer> {
  const parts: string[] = [];
  elements.forEach((e, i) => {
    parts.push(
      `<circle cx="${e.x}" cy="${e.y}" r="7" fill="#1e6bff" fill-opacity="0.85" stroke="#fff" stroke-width="1"/>`,
      `<text x="${e.x}" y="${e.y + 3.5}" text-anchor="middle" font-family="Menlo, monospace" font-size="9" font-weight="bold" fill="#fff">${i}</text>`,
    );
  });
  const { x, y } = action;
  if (x !== null && y !== null) {
    parts.push(
      `<circle cx="${x}" cy="${y}" r="14" fill="none" stroke="#ff2020" stroke-width="3"/>`,
      `<line x1="${x - 20}" y1="${y}" x2="${x + 20}" y2="${y}" stroke="#ff2020" stroke-width="1.5"/>`,
      `<line x1="${x}" y1="${y - 20}" x2="${x}" y2="${y + 20}" stroke="#ff2020" stroke-width="1.5"/>`,
    );
    if (action.toX !== null && action.toY !== null) {
      parts.push(
        `<line x1="${x}" y1="${y}" x2="${action.toX}" y2="${action.toY}" stroke="#ff2020" stroke-width="3"/>`,
        `<circle cx="${action.toX}" cy="${action.toY}" r="6" fill="#ff2020"/>`,
      );
    }
  }
  const label = `${action.type}${x !== null ? ` (${x}, ${y})` : ""}`;
  parts.push(
    `<text x="6" y="${height - 8}" font-family="Menlo, monospace" font-size="13" fill="#ff2020" stroke="#000" stroke-width="3" paint-order="stroke">${escapeXml(label)}</text>`,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join("")}</svg>`;
  return sharp(png).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
}

/**
 * 两张截图某一块里变化像素的占比（0～1）。box 是截图像素 [x, y, 宽, 高]，超出截图的部分截掉。
 * 点击只改一小块的场合（开盲盒、勾选框、对话框的▽消失）整屏变化很小，要看点的那块有没有变。
 */
export async function regionDiff(a: Buffer, b: Buffer, box: [number, number, number, number], pixelDelta = DEFAULT_STABLE.pixelDelta): Promise<number> {
  const ma = await sharp(a).metadata();
  const mb = await sharp(b).metadata();
  const W = Math.min(ma.width ?? 0, mb.width ?? 0);
  const H = Math.min(ma.height ?? 0, mb.height ?? 0);
  const x = Math.max(0, Math.min(W - 1, Math.round(box[0])));
  const y = Math.max(0, Math.min(H - 1, Math.round(box[1])));
  const w = Math.max(1, Math.min(W - x, Math.round(box[0] + box[2]) - x));
  const h = Math.max(1, Math.min(H - y, Math.round(box[1] + box[3]) - y));
  if (W <= 0 || H <= 0) return 0;
  const cut = (png: Buffer) => sharp(png).extract({ left: x, top: y, width: w, height: h }).greyscale().raw().toBuffer();
  return changedRatio(await cut(a), await cut(b), pixelDelta);
}

/** 两张截图之间变化像素的占比（0～1），用来判断动作执行后画面有没有变化。 */
export async function frameDiff(a: Frame, b: Frame, opts: Partial<StableOptions> = {}): Promise<number> {
  const o = { ...DEFAULT_STABLE, ...opts };
  const ta = await thumb(a.png, a.view.width, a.view.height, o.shrink);
  const tb = await thumb(b.png, b.view.width, b.view.height, o.shrink);
  return changedRatio(ta, tb, o.pixelDelta);
}

/** 立即截一张图（不等稳定），宏动作里用来快速判断画面有没有大变化。 */
export async function grab(page: Page): Promise<Frame> {
  const view = page.viewportSize() ?? { width: 0, height: 0 };
  const png = await page.screenshot();
  const meta = await sharp(png).metadata();
  return {
    png,
    width: meta.width ?? view.width,
    height: meta.height ?? view.height,
    view,
    stable: false,
    ms: 0,
    frames: 1,
    curve: [],
  };
}

export interface MovingBox {
  /** 截图像素坐标：左上角和宽高 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 块里的像素平均在几成的相邻帧之间变了（0～1） */
  activity: number;
}

export interface MovingOptions {
  /** 先停手多久（ms）：闲置后才出现的引导有机会出来 */
  idleMs: number;
  /** 连拍几帧、隔多久 */
  shots: number;
  intervalMs: number;
  /** 超过这个比例的相邻帧之间都变了的像素才算"一直在动" */
  minActivity: number;
  /** 块（外接框）面积占整个画面的比例范围：太小是噪点，太大是整片动画（战斗、背景） */
  minArea: number;
  maxArea: number;
  /** 中心在右边这么宽以内的块不要：平台助手（Q 版小人）一直在动 */
  rightEdge: number;
  /** 最多返回几个，按 activity 从高到低 */
  max: number;
}

export const DEFAULT_MOVING: MovingOptions = {
  idleMs: 4000,
  shots: 10,
  intervalMs: 300,
  minActivity: 0.5,
  minArea: 0.0005,
  maxArea: 0.04,
  rightEdge: 0.06,
  max: 6,
};

/**
 * 停手一会儿，连拍几帧，找出画面上持续在动的小块（引导手指、波纹圈、闪烁的箭头常常是这样）。
 * 缩略图上逐像素数"相邻两帧变了几次"，超过一半都在变的像素膨胀一圈后连成块，按面积筛。
 * 返回最后一帧和找到的块（截图像素坐标）。
 */
export async function findMoving(page: Page, opts: Partial<MovingOptions> = {}): Promise<{ frame: Frame; boxes: MovingBox[] }> {
  const o = { ...DEFAULT_MOVING, ...opts };
  await page.waitForTimeout(o.idleMs);
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  const shrink = DEFAULT_STABLE.shrink;
  const tw = Math.max(1, Math.round(width / shrink));
  const th = Math.max(1, Math.round(height / shrink));
  const smalls: Buffer[] = [];
  let png: Buffer = Buffer.alloc(0);
  for (let i = 0; i < o.shots; i++) {
    const at = Date.now();
    png = await page.screenshot();
    smalls.push(await thumb(png, width, height, shrink));
    const rest = o.intervalMs - (Date.now() - at);
    if (i < o.shots - 1 && rest > 0) await page.waitForTimeout(rest);
  }
  const meta = await sharp(png).metadata();
  const frame: Frame = {
    png,
    width: meta.width ?? width,
    height: meta.height ?? height,
    view: { width, height },
    stable: false,
    ms: o.idleMs + o.shots * o.intervalMs,
    frames: o.shots,
    curve: [],
  };
  return { frame, boxes: movingBoxes(smalls, tw, th, frame.width / tw, o) };
}

/** findMoving 的计算部分：smalls 是同样大小（tw×th）的灰度缩略图，k 是截图像素 / 缩略图像素 */
export function movingBoxes(smalls: Buffer[], tw: number, th: number, k: number, opts: Partial<MovingOptions> = {}): MovingBox[] {
  const o = { ...DEFAULT_MOVING, ...opts };
  const pairs = smalls.length - 1;
  if (pairs < 1) return [];
  const n = tw * th;
  const changes = new Uint8Array(n);
  for (let f = 1; f < smalls.length; f++) {
    const a = smalls[f - 1];
    const b = smalls[f];
    for (let i = 0; i < n; i++) if (Math.abs(a[i] - b[i]) > DEFAULT_STABLE.pixelDelta) changes[i]++;
  }
  const hot = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (changes[i] / pairs >= o.minActivity) hot[i] = 1;
  // 膨胀 2 个像素：同一个图标里断开的几处连成一块
  const R = 2;
  const grown = new Uint8Array(n);
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++) {
      if (!hot[y * tw + x]) continue;
      for (let dy = -R; dy <= R; dy++)
        for (let dx = -R; dx <= R; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < th && xx >= 0 && xx < tw) grown[yy * tw + xx] = 1;
        }
    }
  // 连通块（8 邻接），外接框和活跃度只算原来在动的像素
  const label = new Int32Array(n).fill(-1);
  const boxes: MovingBox[] = [];
  const stack: number[] = [];
  for (let s = 0; s < n; s++) {
    if (!grown[s] || label[s] >= 0) continue;
    let x0 = tw, y0 = th, x1 = -1, y1 = -1, sum = 0, cnt = 0;
    label[s] = s;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % tw;
      const y = (i - x) / tw;
      if (hot[i]) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        sum += changes[i] / pairs;
        cnt++;
      }
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= tw || yy >= th) continue;
          const j = yy * tw + xx;
          if (grown[j] && label[j] < 0) {
            label[j] = s;
            stack.push(j);
          }
        }
    }
    if (!cnt) continue;
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const area = (w * h) / n;
    if (area < o.minArea || area > o.maxArea) continue;
    if ((x0 + w / 2) / tw > 1 - o.rightEdge) continue;
    boxes.push({ x: Math.round(x0 * k), y: Math.round(y0 * k), w: Math.round(w * k), h: Math.round(h * k), activity: Math.round((sum / cnt) * 100) / 100 });
  }
  return boxes.sort((a, b) => b.activity - a.activity).slice(0, o.max);
}

/** 在截图上画黄框和编号（从 1 开始），交给 AI 看哪些地方在动 */
export async function drawBoxes(png: Buffer, width: number, height: number, boxes: MovingBox[]): Promise<Buffer> {
  const parts = boxes.flatMap((b, i) => [
    `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="none" stroke="#ffd400" stroke-width="3"/>`,
    `<text x="${b.x + 3}" y="${Math.max(16, b.y - 4)}" font-family="Menlo, monospace" font-size="16" font-weight="bold" fill="#ffd400" stroke="#000" stroke-width="3" paint-order="stroke">${i + 1}</text>`,
  ]);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join("")}</svg>`;
  return sharp(png).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
}
