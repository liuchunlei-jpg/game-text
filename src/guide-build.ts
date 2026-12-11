/**
 * 自动生成引导标识（knowledge/<appId>/guides/，见 guide.ts）：从 AI 每步决策里框出的引导标识（Step.guide）学图标、阈值、点击偏移。
 * 不调用 AI，生成知识时运行。
 *
 * 1. 抠图：每个框用 OpenCV GrabCut 抠出标识本身（背景透明）。
 * 2. 挑图标：同一种标识（kind）的候选两两比（在对方的框附近找），挑能认出最多其他候选的当图标；
 *    它认不出的再挑一个，每种最多 MAX_PER_KIND 个（手指动画的不同状态、淡出时的样子）。
 * 3. 阈值：图标在所有标注过的帧上搜。AI 框了同种标识、而且搜到的位置和框重叠的帧是正样本；AI 说没有标识的帧是负样本。
 *    阈值取正样本和"最像的负样本"之间；分不开、或认得出的正样本太少，就不要这个图标。宁可漏，不误点。
 * 4. 点击偏移：正样本帧上 AI 实际点的位置相对图标左上角，取中位数（一般是指尖）。
 *
 * 人工放的图标（guides.json 里没有 auto 的）一直保留；和人工图标认的是同一个标识的自动图标不要。
 * 自动图标每次重新生成：标注越来越多，图标和阈值也跟着更新。
 */
import { readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { loadCv, searchVariants, templateOf, variantsOf, type CV, type GuideDef, type GuidesFile, type Variant } from "./guide.js";

/**
 * 自动生成图标先关掉：GrabCut 抠图慢，抠出来的常连着背景（auto-hand-2 是手指连着一栋楼），跑局时的帮助也不大。
 * 关掉时生成知识会删掉已有的自动图标（人工图标保留）；AI 每步框引导标识的标注照常记录，以后优化了改回 true 就能用上。
 */
const AUTO_GUIDES = false;
/** 每种标识最多几个图标 */
const MAX_PER_KIND = 3;
/** 一个图标至少要认出几个别的候选（不算自己），才算反复出现的标识 */
const MIN_SUPPORT = 2;
/** 候选两两比时，像素差不超过这个算"认得出" */
const SIM = 35;
/** 正样本至少这么多帧才要这个图标 */
const MIN_POS = 3;
/** 阈值至少比最像的负样本小这么多 */
const NEG_MARGIN = 0.5;
/** 转了角度时的阈值至少比转着找时最像的负样本小这么多（角度多，误认的机会也多，留得多一点） */
const ROTATED_MARGIN = 1;
/** 同一种标识的候选太多时只取这么多（均匀抽） */
const MAX_CANDIDATES = 60;
/** AI 的框四边各放大这么多（占框的比例）再抠 */
const BOX_GROW = 0.15;
/** 抠出来的标识占框面积的比例要在这个范围里（太小是没抠到，太大是连背景一起抠了） */
const FG_MIN = 0.08;
const FG_MAX = 0.95;

type Kind = NonNullable<GuideBox>["kind"];
interface GuideBox {
  kind: "hand" | "ring" | "arrow" | "highlight" | "other";
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 一帧 AI 的标注：guide 为 null 表示 AI 看了说没有引导标识 */
export interface LabeledFrame {
  png: string;
  guide: GuideBox | null;
  /** AI 点的位置（截图像素） */
  click: { x: number; y: number } | null;
}

/** 读几局里 AI 标注过引导标识的帧（旧局的决策没有 guide 字段，不算） */
export async function labeledFrames(dirs: string[]): Promise<LabeledFrame[]> {
  const out: LabeledFrame[] = [];
  for (const dir of dirs) {
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^\d{4}\.json$/.test(f)).sort();
    for (const f of files) {
      const png = join(dir, f.replace(".json", ".png"));
      if (!existsSync(png)) continue;
      const j = JSON.parse(await readFile(join(dir, f), "utf8"));
      const st = j.decision?.step;
      if (j.auto || !st || !("guide" in st)) continue;
      const a = st.action;
      const click = ["click", "repeat", "press"].includes(a?.type) && a.x != null && a.y != null ? { x: a.x, y: a.y } : null;
      const g = st.guide;
      const ok = g && g.w > 4 && g.h > 4;
      out.push({ png, guide: ok ? { kind: g.kind, x: g.x, y: g.y, w: g.w, h: g.h } : null, click });
    }
  }
  return out;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- opencv.js 的 Mat */
type Mat = any;

interface Icon {
  kind: Kind;
  tpl: Mat;
  mask: Mat;
  pixels: number;
  w: number;
  h: number;
  rgba: Buffer;
  /** 抠出来的位置（帧内，截图像素） */
  x: number;
  y: number;
  png: string;
  /** 这个候选的框附近一块（找别的候选用） */
  ctx: Mat;
  ctxX: number;
  ctxY: number;
}

/** 读一帧（按 width 缩放）成 RGB Mat */
async function readFrame(cv: CV, png: string, width: number): Promise<{ m: Mat; k: number }> {
  const img = sharp(png);
  const meta = await img.metadata();
  const k = (meta.width ?? width) / width;
  const { data, info } = await (k === 1 ? img : img.resize({ width })).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const m = new cv.Mat(info.height, info.width, cv.CV_8UC3);
  m.data.set(data);
  return { m, k };
}

/** 在图里找模板：像素差最小的位置 */
function match(cv: CV, img: Mat, t: { tpl: Mat; mask: Mat; pixels: number; w: number; h: number }): { diff: number; x: number; y: number } | null {
  if (t.w > img.cols || t.h > img.rows || t.pixels === 0) return null;
  const res = new cv.Mat();
  cv.matchTemplate(img, t.tpl, res, cv.TM_SQDIFF, t.mask);
  const r = cv.minMaxLoc(res);
  res.delete();
  return { diff: Math.sqrt(Math.max(0, r.minVal) / t.pixels / 3), x: r.minLoc.x, y: r.minLoc.y };
}

/** 按框抠出标识；抠不出来（太小、连背景一起）返回 null */
function cutout(cv: CV, frame: Mat, box: GuideBox, png: string): Icon | null {
  const W = frame.cols;
  const H = frame.rows;
  // AI 的框常常框不全（切掉指尖、手腕）：GrabCut 把框外一律当背景，所以先把框四边各放大 BOX_GROW，多出来的背景交给 GrabCut 去掉
  const gx = box.w * BOX_GROW;
  const gy = box.h * BOX_GROW;
  const bx = Math.max(1, Math.round(box.x - gx));
  const by = Math.max(1, Math.round(box.y - gy));
  const bw = Math.min(W - bx - 1, Math.round(box.w + 2 * gx));
  const bh = Math.min(H - by - 1, Math.round(box.h + 2 * gy));
  if (bw < 6 || bh < 6) return null;
  const pad = Math.round(Math.max(bw, bh) * 0.25) + 4;
  const rx = Math.max(0, bx - pad);
  const ry = Math.max(0, by - pad);
  const rw = Math.min(W, bx + bw + pad) - rx;
  const rh = Math.min(H, by + bh + pad) - ry;
  const region = frame.roi(new cv.Rect(rx, ry, rw, rh));
  const mask = new cv.Mat();
  const bg = new cv.Mat();
  const fg = new cv.Mat();
  try {
    cv.grabCut(region, mask, new cv.Rect(bx - rx, by - ry, bw, bh), bg, fg, 5, cv.GC_INIT_WITH_RECT);
    // 前景的外接框
    let x0 = rw, y0 = rh, x1 = -1, y1 = -1, n = 0;
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const v = mask.data[y * rw + x];
        if (v !== cv.GC_FGD && v !== cv.GC_PR_FGD) continue;
        n++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    const ratio = n / (bw * bh);
    if (x1 < 0 || ratio < FG_MIN || ratio > FG_MAX) return null;
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const rgba = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = (y + y0) * rw + (x + x0);
        const p = region.ucharPtr(y + y0, x + x0);
        const o = (y * w + x) * 4;
        rgba[o] = p[0];
        rgba[o + 1] = p[1];
        rgba[o + 2] = p[2];
        const v = mask.data[src];
        rgba[o + 3] = v === cv.GC_FGD || v === cv.GC_PR_FGD ? 255 : 0;
      }
    }
    const t = templateOf(cv, rgba, w, h);
    const x = rx + x0;
    const y = ry + y0;
    // 框附近一块：边长各放出一个标识的大小，够别的候选在里面找
    const m = Math.max(w, h);
    const cx = Math.max(0, x - m);
    const cy = Math.max(0, y - m);
    const ctxRect = new cv.Rect(cx, cy, Math.min(W, x + w + m) - cx, Math.min(H, y + h + m) - cy);
    // 要 copyTo：这个 opencv.js 的 roi().clone() 不复制数据（还指着原图），原图 delete 后就是垃圾
    const ctxRoi = frame.roi(ctxRect);
    const ctx = new cv.Mat();
    ctxRoi.copyTo(ctx);
    ctxRoi.delete();
    return { kind: box.kind, ...t, w, h, rgba, x, y, png, ctx, ctxX: cx, ctxY: cy };
  } finally {
    region.delete();
    mask.delete();
    bg.delete();
    fg.delete();
  }
}

/** 转出来的模板用完释放（不转的那个和图标共用，不在这里释放） */
function freeVariant(v: Variant): void {
  if (v.angle !== 0) {
    v.tpl.delete();
    v.mask.delete();
  }
  v.half?.tpl.delete();
  v.half?.mask.delete();
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor((v.length - 1) / 2)];

/** 两个框重叠的部分占小的那个的比例 */
function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / Math.min(a.w * a.h, b.w * b.h);
}

export interface BuiltGuide {
  def: GuideDef;
  rgba: Buffer;
  w: number;
  h: number;
}

export interface BuildResult {
  screenWidth: number;
  guides: BuiltGuide[];
  log: string[];
}

/** 已有的人工图标（用来去重） */
export interface ManualIcon {
  def: GuideDef;
  tpl: Mat;
  mask: Mat;
  pixels: number;
  w: number;
  h: number;
}

/**
 * 从标注帧生成图标。screenWidth：图标对应的截图宽度（不同宽度的帧先缩放到它）。
 * manual：已有的人工图标，和它们认的是同一个标识的自动图标不要。
 */
export async function buildGuideIcons(frames: LabeledFrame[], screenWidth: number, manual: ManualIcon[] = []): Promise<BuildResult> {
  const cv = await loadCv();
  const log: string[] = [];
  const boxed = frames.filter((f) => f.guide);
  log.push(`AI 标注过的帧 ${frames.length}，其中框了引导标识 ${boxed.length}`);
  // 1. 抠图
  const byKind = new Map<Kind, LabeledFrame[]>();
  for (const f of boxed) byKind.set(f.guide!.kind, [...(byKind.get(f.guide!.kind) ?? []), f]);
  const chosen: Icon[] = [];
  for (const [kind, list] of byKind) {
    const step = Math.max(1, list.length / MAX_CANDIDATES);
    const sample = list.length > MAX_CANDIDATES ? Array.from({ length: MAX_CANDIDATES }, (_, i) => list[Math.floor(i * step)]) : list;
    const cands: Icon[] = [];
    for (const f of sample) {
      const { m, k } = await readFrame(cv, f.png, screenWidth);
      const g = f.guide!;
      const c = cutout(cv, m, { ...g, x: g.x / k, y: g.y / k, w: g.w / k, h: g.h / k }, f.png);
      m.delete();
      if (c) cands.push(c);
    }
    // 2. 两两比，贪心挑图标
    const sim = cands.map((a) => cands.map((b) => (a === b ? 0 : (match(cv, b.ctx, a)?.diff ?? Infinity))));
    let left = cands.map((_, i) => i);
    const picked: number[] = [];
    while (left.length && picked.length < MAX_PER_KIND) {
      let best = -1;
      let bestCover: number[] = [];
      for (const i of left) {
        const cover = left.filter((j) => j !== i && sim[i][j] <= SIM);
        const better =
          cover.length > bestCover.length ||
          (cover.length === bestCover.length && best >= 0 && median(cover.map((j) => sim[i][j])) < median(bestCover.map((j) => sim[best][j])));
        if (best < 0 || better) {
          best = i;
          bestCover = cover;
        }
      }
      if (bestCover.length < MIN_SUPPORT) break;
      picked.push(best);
      left = left.filter((j) => j !== best && !bestCover.includes(j));
    }
    log.push(`  ${kind}：抠出 ${cands.length}/${sample.length} 个候选，挑出 ${picked.length} 个图标`);
    for (const i of picked) {
      const c = cands[i];
      // 和人工图标认的是同一个标识：不要
      const dup = manual.find((mi) => {
        const r = match(cv, c.ctx, mi);
        return r !== null && r.diff <= mi.def.threshold;
      });
      if (dup) {
        log.push(`    图标（${c.w}×${c.h}）和人工图标「${dup.def.kind}」是同一个标识，不要`);
        continue;
      }
      chosen.push(c);
    }
    for (const c of cands) {
      if (chosen.includes(c)) continue;
      c.ctx.delete();
      c.tpl.delete();
      c.mask.delete();
    }
  }
  if (!chosen.length) return { screenWidth, guides: [], log };

  // 3. 每帧解码一次，所有图标一起搜：不转（定阈值、偏移）和转着找（定转了角度时的阈值）分开记
  const variants = chosen.map((c) => variantsOf(cv, c));
  const results = chosen.map(() => [] as { f: LabeledFrame; diff: number; x: number; y: number; k: number; rotated: number }[]);
  for (const f of frames) {
    const { m, k } = await readFrame(cv, f.png, screenWidth);
    for (const [i, c] of chosen.entries()) {
      const r = match(cv, m, c);
      const rr = searchVariants(cv, m, variants[i].filter((v) => v.angle !== 0));
      if (r) results[i].push({ f, ...r, k, rotated: rr?.diff ?? Infinity });
    }
    m.delete();
  }
  for (const vs of variants) for (const v of vs) freeVariant(v);
  const guides: BuiltGuide[] = [];
  const count = new Map<Kind, number>();
  /** 每种标识已经要了的图标认得出的帧：后面的图标要多认出别的帧才要（它本来就是挑来补前面认不出的） */
  const covered = new Map<Kind, Set<LabeledFrame>>();
  for (const [i, c] of chosen.entries()) {
    const pos: typeof results[number] = [];
    const neg: number[] = [];
    const negR: number[] = [];
    for (const r of results[i]) {
      const g = r.f.guide;
      if (!g) {
        neg.push(r.diff);
        negR.push(r.rotated);
      }
      else if (g.kind === c.kind && overlap({ x: r.x, y: r.y, w: c.w, h: c.h }, { x: g.x / r.k, y: g.y / r.k, w: g.w / r.k, h: g.h / r.k }) >= 0.3) pos.push(r);
    }
    neg.sort((a, b) => a - b);
    // 严格按最像的负样本：AI 漏标了标识只会让阈值偏紧（漏认），不会误点
    const negQ = neg[0] ?? Infinity;
    const good = pos.filter((p) => p.diff < negQ - NEG_MARGIN).sort((a, b) => a.diff - b.diff);
    const name = `${c.kind}（${c.w}×${c.h}）`;
    if (good.length < MIN_POS) {
      log.push(`    ${name}：正样本 ${pos.length}，比最像的负样本（${negQ.toFixed(1)}）更像的只有 ${good.length} 个，不要`);
      continue;
    }
    const seen = covered.get(c.kind) ?? new Set<LabeledFrame>();
    const extra = good.filter((p) => !seen.has(p.f)).length;
    if (seen.size && extra === 0) {
      log.push(`    ${name}：认得出的 ${good.length} 个正样本前面的图标都认得出，多余，不要`);
      continue;
    }
    const note = seen.size ? `，前面的图标认不出的 ${extra} 个：${good.filter((p) => !seen.has(p.f)).map((p) => p.f.png.split("/").slice(-2).join("/")).join("、")}` : "";
    for (const p of good) seen.add(p.f);
    covered.set(c.kind, seen);
    const worst = good.at(-1)!.diff;
    const threshold = Math.round(Math.min(negQ - NEG_MARGIN, Number.isFinite(negQ) ? (worst + negQ) / 2 : worst + 2) * 10) / 10;
    // 转了角度：比转着找时最像的负样本还像才算（留 ROTATED_MARGIN），也不比不转时松
    const bestR = Math.min(...negR);
    const rotatedThreshold = Math.round(Math.min(threshold, bestR - ROTATED_MARGIN) * 10) / 10;
    // 4. 点击偏移
    const offs = good
      .filter((p) => p.f.click)
      .map((p) => ({ dx: p.f.click!.x / p.k - p.x, dy: p.f.click!.y / p.k - p.y }))
      .filter((o) => Math.hypot(o.dx, o.dy) <= 2 * Math.max(c.w, c.h) + 80);
    const offset = offs.length ? { x: Math.round(median(offs.map((o) => o.dx))), y: Math.round(median(offs.map((o) => o.dy))) } : null;
    const n = (count.get(c.kind) ?? 0) + 1;
    count.set(c.kind, n);
    const id = `auto-${c.kind}-${n}`;
    log.push(
      `    ${name} → ${id}：正样本 ${pos.length}（认得出 ${good.length}${note}，最不像的 ${worst.toFixed(1)}），负样本 ${neg.length}（最像的 ${neg[0]?.toFixed(1) ?? "无"}），阈值 ${threshold}（转了角度 ${rotatedThreshold}），点击偏移 ${offset ? `(${offset.x}, ${offset.y})` : "无（点图标中心）"}`,
    );
    guides.push({
      def: {
        id,
        auto: true,
        kind: KIND_NAME[c.kind],
        file: `${id}.png`,
        threshold,
        rotatedThreshold,
        offset,
        source: { png: c.png, by: "AI 框选 + OpenCV GrabCut（自动）" },
        stats: { positives: pos.length, matched: good.length, negatives: neg.length, worstPositive: worst, bestNegative: neg[0] ?? null, bestNegativeRotated: Number.isFinite(bestR) ? bestR : null },
      },
      rgba: c.rgba,
      w: c.w,
      h: c.h,
    });
  }
  for (const c of chosen) {
    c.ctx.delete();
    c.tpl.delete();
    c.mask.delete();
  }
  return { screenWidth, guides, log };
}

const KIND_NAME: Record<Kind, string> = { hand: "手指", ring: "光圈", arrow: "箭头", highlight: "高亮", other: "引导标识" };

/**
 * 生成并写入 knowledge/<appId>/guides/：保留人工图标，自动图标换成新生成的。
 * dirs：所有用来学的局（探索、自测、正式运行……，只用其中 AI 标注过的帧）。
 */
export async function writeGuides(guidesDir: string, dirs: string[]): Promise<void> {
  if (!AUTO_GUIDES) {
    console.log("\n引导标识：自动生成已关闭（guide-build.ts 的 AUTO_GUIDES），只保留人工图标");
    await dropAutoGuides(guidesDir);
    return;
  }
  const frames = await labeledFrames(dirs);
  console.log("\n引导标识（从 AI 框出的标识自动生成图标，不调用 AI）：");
  if (!frames.length) {
    console.log("  还没有 AI 标注过引导标识的局（标注是后来加的，之后跑的局才有），不生成");
    return;
  }
  const cv = await loadCv();
  let old: GuidesFile | null = null;
  try {
    old = JSON.parse(await readFile(join(guidesDir, "guides.json"), "utf8"));
  } catch {}
  const manualDefs = (old?.guides ?? []).filter((g) => !g.auto);
  const first = await sharp(frames[0].png).metadata();
  const screenWidth = old?.screenWidth ?? first.width ?? 750;
  const manual: ManualIcon[] = [];
  for (const def of manualDefs) {
    const { data, info } = await sharp(join(guidesDir, def.file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    manual.push({ def, ...templateOf(cv, data, info.width, info.height), w: info.width, h: info.height });
  }
  const r = await buildGuideIcons(frames, screenWidth, manual);
  for (const l of r.log) console.log(`  ${l}`);
  for (const m of manual) {
    m.tpl.delete();
    m.mask.delete();
  }
  await mkdir(guidesDir, { recursive: true });
  // 旧的自动图标删掉，换成这次的
  for (const f of await readdir(guidesDir)) if (/^auto-.*\.png$/.test(f)) await rm(join(guidesDir, f));
  for (const g of r.guides) {
    await sharp(g.rgba, { raw: { width: g.w, height: g.h, channels: 4 } }).png().toFile(join(guidesDir, g.def.file));
  }
  const all = [...manualDefs, ...r.guides.map((g) => g.def)];
  if (!all.length) {
    // 旧的 guides.json 里还记着刚删掉的自动图标，不删的话跑局时会去读不存在的图
    await rm(join(guidesDir, "guides.json"), { force: true });
    console.log("  没有可用的引导图标");
    return;
  }
  const file = { builtAt: new Date().toISOString(), screenWidth, guides: all };
  await writeFile(join(guidesDir, "guides.json"), JSON.stringify(file, null, 1) + "\n");
  console.log(`  共 ${all.length} 个图标（人工 ${manualDefs.length}，自动 ${r.guides.length}）`);
}

/** 删掉自动图标，只留人工图标；一个都不剩就删掉 guides.json（跑局时就不认引导标识） */
async function dropAutoGuides(guidesDir: string): Promise<void> {
  let old: GuidesFile | null = null;
  try {
    old = JSON.parse(await readFile(join(guidesDir, "guides.json"), "utf8"));
  } catch {
    return;
  }
  for (const f of await readdir(guidesDir)) if (/^auto-.*\.png$/.test(f)) await rm(join(guidesDir, f));
  const manual = (old?.guides ?? []).filter((g) => !g.auto);
  if (manual.length === old?.guides?.length) return;
  if (!manual.length) {
    await rm(join(guidesDir, "guides.json"), { force: true });
    console.log("  删掉了自动图标，没有人工图标，跑局时不认引导标识");
    return;
  }
  await writeFile(join(guidesDir, "guides.json"), JSON.stringify({ ...old, guides: manual }, null, 1) + "\n");
  console.log(`  删掉了自动图标，留下人工图标 ${manual.length} 个`);
}
