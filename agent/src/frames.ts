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

/** 曲线的一行摘要，比如 "38.2% 12.0% 0.4% 0.1%" */
export function curveSummary(curve: CurvePoint[]): string {
  return curve.map((p) => `${(p.adj * 100).toFixed(1)}%`).join(" ");
}

export type Mark =
  | { type: "click" | "press" | "repeat"; x: number; y: number }
  | { type: "drag"; x: number; y: number; toX: number; toY: number };

/** 在截图上画出点击位置（红圈 + 十字），拖动画箭头线。 */
export async function drawMark(png: Buffer, width: number, height: number, mark: Mark, label = ""): Promise<Buffer> {
  const { x, y } = mark;
  const parts = [
    `<circle cx="${x}" cy="${y}" r="14" fill="none" stroke="#ff2020" stroke-width="3"/>`,
    `<line x1="${x - 20}" y1="${y}" x2="${x + 20}" y2="${y}" stroke="#ff2020" stroke-width="1.5"/>`,
    `<line x1="${x}" y1="${y - 20}" x2="${x}" y2="${y + 20}" stroke="#ff2020" stroke-width="1.5"/>`,
  ];
  if (mark.type === "drag") {
    parts.push(
      `<line x1="${x}" y1="${y}" x2="${mark.toX}" y2="${mark.toY}" stroke="#ff2020" stroke-width="3"/>`,
      `<circle cx="${mark.toX}" cy="${mark.toY}" r="6" fill="#ff2020"/>`,
    );
  }
  const text = label || `(${x}, ${y})`;
  const tx = Math.min(Math.max(x + 18, 4), width - 8 * text.length);
  const ty = y > 30 ? y - 18 : y + 34;
  parts.push(
    `<text x="${tx}" y="${ty}" font-family="Menlo, monospace" font-size="13" fill="#ff2020" stroke="#000" stroke-width="3" paint-order="stroke">${escapeXml(text)}</text>`,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join("")}</svg>`;
  return sharp(png).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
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
