/**
 * 整理一局录像给模型读（author 第 1 段"读局"的材料），不调用模型：
 *
 * - timeline.md   每帧一行：做了什么（截图像素）、之前停了多久、之后画面变了多少、等级、上报、已有的标注
 * - sheet-NN.png  缩略图拼图，每张 12 帧，标上帧号和点击位置：先看拼图过一遍全局，需要时再看原图 NNNN.png
 *
 * 写到 <局的目录>/author/（局的目录不提交）。命令：npm run g -- template prepare <局的目录>
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import type { Action } from "../browser.js";
import { loadConfig } from "../config.js";
import { runFrames, type RunFrame } from "../script/check.js";

/** 每张拼图几帧 */
const PER_SHEET = 12;
/** 缩略图长边（像素） */
const THUMB_LONG = 400;
/** 帧号标签的高度 */
const LABEL_H = 26;

/** 上报里和进度无关、每局都刷屏的 */
const NOISE = /^(misc_|g_heartbeat$|g_active$)/;

export interface Prepared {
  dir: string;
  timeline: string;
  sheets: string[];
  frames: number;
}

export async function prepare(runDir: string): Promise<Prepared> {
  const run = JSON.parse(await readFile(join(runDir, "run.json"), "utf8")) as { appId: string; goalId: string };
  const config = await loadConfig(run.appId, run.goalId);
  const scale = config.browser.scale;
  const frames = await runFrames([runDir]);
  const out = join(runDir, "author");
  await mkdir(out, { recursive: true });

  const lines = [
    `# ${run.appId} / ${run.goalId}：${basename(runDir)}`,
    "",
    `${frames.length} 帧，每帧是做动作的那一刻的截图（${basename(runDir)}/NNNN.png）。坐标是截图像素（${config.browser.viewport.width * scale}×${config.browser.viewport.height * scale}）。`,
    "「之前停」是上一个动作到这个动作之间停了多久；「之后变化」是动作后画面变了多少。标注是 AI 事后补的（learn），仅供参考。",
    "",
    "| 帧 | 步骤 | 谁 | 动作 | 之前停 | 之后变化 | 等级 | 上报 | 标注 |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const f of frames) {
    const j = f.json ?? {};
    const rec = (j.record ?? {}) as { screen?: string; target?: string; note?: string; events?: string[] };
    const events = [...new Set((rec.events ?? []).filter((e) => !NOISE.test(e)))].join(" ");
    const note = [rec.screen, rec.target && !rec.target.startsWith("人类演示") ? rec.target : "", rec.note?.startsWith("同一位置连点") ? rec.note : ""]
      .filter(Boolean)
      .join(" / ");
    lines.push(
      `| ${f.id.split("/")[1]} | ${f.goalStep ?? ""} | ${f.by} | ${f.action ? actText(f.action, scale) : ""} | ${sec(j.idleMs)} | ${pct(j.diff)} | ${j.level ?? ""} | ${events} | ${note.replace(/\|/g, "/")} |`,
    );
  }
  const timeline = join(out, "timeline.md");
  await writeFile(timeline, lines.join("\n") + "\n");

  const sheets: string[] = [];
  for (let k = 0; k * PER_SHEET < frames.length; k++) {
    const file = join(out, `sheet-${String(k + 1).padStart(2, "0")}.png`);
    await sheet(frames.slice(k * PER_SHEET, (k + 1) * PER_SHEET), scale, file);
    sheets.push(file);
  }
  return { dir: out, timeline, sheets, frames: frames.length };
}

const sec = (ms: unknown) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)}s` : "");
const pct = (d: unknown) => (typeof d === "number" ? `${Math.round(d * 100)}%` : "");

function actText(a: Action, s: number): string {
  const p = a as { x?: number; y?: number; toX?: number; toY?: number; key?: string };
  const r = (v?: number) => Math.round((v ?? 0) * s);
  if (a.type === "drag") return `drag(${r(p.x)},${r(p.y)}→${r(p.toX)},${r(p.toY)})`;
  if (a.type === "key") return `key(${p.key})`;
  if ("x" in a) return `${a.type}(${r(p.x)},${r(p.y)})`;
  return a.type;
}

/** 一张拼图：竖屏 4 列、横屏 3 列；每格上面一行帧号和动作，点击位置画红圈 */
async function sheet(frames: RunFrame[], scale: number, file: string): Promise<void> {
  const meta = await sharp(frames[0].png).metadata();
  const W = meta.width ?? 750;
  const H = meta.height ?? 1334;
  const k = THUMB_LONG / Math.max(W, H);
  const tw = Math.round(W * k);
  const th = Math.round(H * k);
  const cols = H >= W ? 4 : 3;
  const rows = Math.ceil(frames.length / cols);
  const cw = tw + 8;
  const ch = th + LABEL_H + 8;
  const parts: OverlayOptions[] = [];
  for (const [n, f] of frames.entries()) {
    const left = (n % cols) * cw + 4;
    const top = Math.floor(n / cols) * ch + 4;
    const a = f.action as { type?: string; x?: number; y?: number; toX?: number; toY?: number } | null;
    const marks: string[] = [];
    if (a && typeof a.x === "number" && typeof a.y === "number") {
      const x = a.x * scale * k;
      const y = a.y * scale * k;
      marks.push(`<circle cx="${x}" cy="${y}" r="12" fill="none" stroke="#ff2020" stroke-width="3"/><circle cx="${x}" cy="${y}" r="2.5" fill="#ff2020"/>`);
      if (a.type === "drag" && typeof a.toX === "number" && typeof a.toY === "number")
        marks.push(`<line x1="${x}" y1="${y}" x2="${a.toX * scale * k}" y2="${a.toY * scale * k}" stroke="#ff2020" stroke-width="3"/>`);
    }
    const thumb = await sharp(f.png)
      .resize(tw, th)
      .composite([{ input: Buffer.from(`<svg width="${tw}" height="${th}">${marks.join("")}</svg>`), top: 0, left: 0 }])
      .png()
      .toBuffer();
    const label = `#${f.id.split("/")[1]}${a?.type ? ` ${a.type}` : ""}${f.goalStep ? ` ${f.goalStep}` : ""}`;
    parts.push({
      input: Buffer.from(
        `<svg width="${tw}" height="${LABEL_H}"><rect width="100%" height="100%" fill="#222"/><text x="6" y="19" font-family="Helvetica, Arial, sans-serif" font-size="17" font-weight="bold" fill="#fff">${label}</text></svg>`,
      ),
      top,
      left,
    });
    parts.push({ input: thumb, top: top + LABEL_H, left });
  }
  await sharp({ create: { width: cols * cw, height: rows * ch, channels: 3, background: "#888" } })
    .composite(parts)
    .png()
    .toFile(file);
}

/** 截图加坐标网格（每 step 像素一条线，标上数），给模型读坐标、框模板用。写到 <局的目录>/author/grid-NNNN.png */
export async function grid(png: string, step = 100): Promise<string> {
  const { width: W = 750, height: H = 1334 } = await sharp(png).metadata();
  const lines: string[] = [];
  for (let y = 0; y <= H; y += step)
    lines.push(`<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#00ff00" stroke-width="2"/><text x="4" y="${y - 4}" font-size="26" font-family="Helvetica, Arial, sans-serif" fill="#00ff00" stroke="#000" stroke-width="0.8">${y}</text>`);
  for (let x = 0; x <= W; x += step)
    lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="#00ffff" stroke-width="2"/><text x="${x + 3}" y="26" font-size="24" font-family="Helvetica, Arial, sans-serif" fill="#00ffff" stroke="#000" stroke-width="0.8">${x}</text>`);
  const out = join(dirname(png), "author", `grid-${basename(png)}`);
  await mkdir(dirname(out), { recursive: true });
  await sharp(png)
    .composite([{ input: Buffer.from(`<svg width="${W}" height="${H}">${lines.join("")}</svg>`), top: 0, left: 0 }])
    .png()
    .toFile(out);
  return out;
}
