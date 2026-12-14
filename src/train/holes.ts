/**
 * train 第 ② 步：从跑过的局里找脚本的漏洞（程序做，不调用模型，docs/auto-onboarding.md「train」）。
 *
 * 看这些：
 * - 交给了 AI 的帧，以及 AI 在那里做了什么（run.json 的 goalSteps[].aiFrames + 每帧 json 的 decision）
 * - 命中了规则、但画面几乎没变的帧（点歪了、阈值太松）
 * - 认得慢：模板最后认出来了，但前面几帧同一个画面上它差一点没认出（动画、呼吸的光环），中间被别的规则接住、点了没反应
 * - 脚本里定义过、这一轮一次都没用上的规则
 * - 脚本怎么结束的（走完了但没成功、出错）
 * - 整局没成功的（停下的原因）
 *
 * 同类问题合成一个漏洞（按画面 + 交给 AI 的原因、规则名等归组），截图最多留 MAX_FRAMES 张。
 * 只读局，不改任何东西。
 */
import { access, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { dhash, hamming } from "../hash.js";
import { autoScriptDir, goalScriptDir } from "../paths.js";
import { loadScript } from "../script/load.js";
import { UNKNOWN_RULE } from "../script/rules.js";
import { responded, tapRegion } from "../script/game.js";
import { regionDiff } from "../frames.js";
import { Templates, templatesDir } from "../script/templates.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 按可选字段读 */
type Json = any;

export type HoleKind = "ai" | "fail" | "no-change" | "slow" | "ended" | "unused";

export interface HoleFrame {
  /** 「局目录名/NNNN」 */
  ref: string;
  frame: number;
  png: string;
  /** AI 做动作的那一刻，标了框的截图；没有就是 null */
  mark: string | null;
  /** 这一帧交给 AI 的原因 */
  why?: string;
  /** AI 当时做了什么（只有交给 AI 的帧有） */
  ai?: string;
}

/** 认得慢的模板：在哪几帧漏认了、最像的一处差多少（程序自动加 alts 用） */
export interface SlowInfo {
  template: string;
  threshold: number;
  /** box：这一帧上最像的一处（截图像素），加 alts 就截这一块 */
  misses: { ref: string; png: string; diff: number; box: [number, number, number, number] }[];
}

export interface Hole {
  kind: HoleKind;
  key: string;
  title: string;
  detail: string;
  /** 涉及哪条规则（交给 AI 的 why 里也会写）；同一条规则的洞合并 */
  rule?: string;
  frames: HoleFrame[];
  /** 首帧截图的指纹：跨轮认同一个洞用（见 sameHole）；没有帧就没有 */
  hash?: string;
  /** 认得慢的洞才有 */
  slow?: SlowInfo;
  /** 出现了几次（几帧、几局、几条规则） */
  count: number;
}

export interface TrainRun {
  dir: string;
  name: string;
  ok: boolean;
  stopReason: string;
  /** 成功，而且有脚本的步骤一次 AI 都没调用 */
  clean: boolean;
  llmCalls: number;
  costUsd: number;
  minutes: number;
  steps: number;
}

export interface Detection {
  runs: TrainRun[];
  holes: Hole[];
}

/** 画面变化低于它算"画面没变"（和 src/main.ts 的 NO_CHANGE 一致） */
const NO_CHANGE = 0.03;
/** 一个漏洞最多留几张截图 */
const MAX_FRAMES = 4;
/** 失败、脚本结束时附最后几帧 */
const TAIL_FRAMES = 3;
/** 认得慢：往前最多看几帧 */
const SLOW_LOOKBACK = 8;
/** 认得慢：前后两帧画面变化不超过它算同一个画面（帧 json 的 diff 是这一帧动手后的变化） */
const SLOW_SAME_SCREEN = 0.25;
/** 认得慢：最像的一处差不超过阈值的几倍才算"差一点没认出"（再大就是根本不是这个画面） */
const SLOW_MISS_RATIO = 3.5;
/** 认得慢：最像的一处离最后认出的位置不超过这么多像素 */
const SLOW_NEAR_PX = 40;
/** 认得慢：漏认的帧必须是卡着的——别的规则点了没反应：整屏变化 < NO_CHANGE，或点的那块变化低于它 */
const SLOW_STUCK_LOCAL = 0.1;
/** 认得慢：一局里至少漏认几帧才算 */
const SLOW_MIN_MISSES = 2;
/** 认得慢：一个模板最多记几帧漏认 */
const SLOW_MAX_MISSES = 8;

const KIND_ORDER: HoleKind[] = ["ai", "fail", "no-change", "slow", "ended", "unused"];
export const KIND_TEXT: Record<HoleKind, string> = {
  ai: "交给 AI",
  fail: "整局失败",
  "no-change": "点了没反应",
  slow: "认得慢",
  ended: "脚本提前结束",
  unused: "没用上的规则",
};

/** 选洞时的权重：按影响，不按类型一刀切 */
const KIND_WEIGHT: Record<HoleKind, number> = { ai: 3, fail: 5, "no-change": 1, slow: 1, ended: 2, unused: 0.5 };
export const holeScore = (h: Hole) => h.count * KIND_WEIGHT[h.kind];

/** 同一个画面在不同局里的描述名可能不同（建筑面板叫了三种名字）：用首帧指纹合并，差 ≤ 40 位算同一画面 */
const MERGE_HASH_DIST = 40;

async function readJson(path: string): Promise<Json | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** 一局里每一帧的 json（按步数） */
async function framesOf(dir: string): Promise<Map<number, Json>> {
  const out = new Map<number, Json>();
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    const m = /^(\d{4})\.json$/.exec(f);
    if (!m) continue;
    const j = await readJson(join(dir, f));
    if (j) out.set(Number(m[1]), j);
  }
  return out;
}

/** AI 在这一帧做了什么：动作、目标、坐标、理由 */
function aiActionText(j: Json | undefined): string {
  if (!j) return "（这一帧没有记录）";
  if (j.error) return `AI 调用失败：${j.error}`;
  const a = j.decision?.step?.action;
  if (!a) return "（AI 没有给出动作）";
  const pos = typeof a.x === "number" && typeof a.y === "number" ? `（${a.x}, ${a.y}）` : "";
  return `${a.type}${a.target ? `「${a.target}」` : ""}${pos}${a.reason ? `；理由：${a.reason}` : ""}`;
}

const pct = (d: number) => `${(d * 100).toFixed(1)}%`;

interface Group {
  hole: Hole;
  frames: HoleFrame[];
}

/** 同类画面合并：AI 洞按首帧指纹归组，避免同一块面板在不同局里被描述成几个画面、占掉修复名额 */
function mergeByScreen(holes: Hole[]): Hole[] {
  const out: Hole[] = [];
  const clusters: { hash: string; hole: Hole }[] = [];
  for (const h of holes) {
    if (h.kind !== "ai" || !h.frames.length) {
      out.push(h);
      continue;
    }
    const hash = h.hash;
    if (!hash) {
      out.push(h);
      continue;
    }
    const same = clusters.find((c) => hamming(c.hash, hash) <= MERGE_HASH_DIST);
    if (!same) {
      clusters.push({ hash, hole: h });
      out.push(h);
      continue;
    }
    same.hole.count += h.count;
    for (const f of h.frames) {
      if (same.hole.frames.length >= MAX_FRAMES) break;
      if (!same.hole.frames.some((x) => x.ref === f.ref)) same.hole.frames.push(f);
    }
    if (!same.hole.detail.includes(h.title)) same.hole.detail += `\n同类画面（自动合并）：${h.title}`;
  }
  return out;
}

/** 同一条规则、画面也相同才合并：点不动和交给 AI 往往是同一个根因；通用规则（吹气框）在不同画面上不能混 */
function mergeByRule(holes: Hole[]): Hole[] {
  const out: Hole[] = [];
  const clusters: { rule: string; hash: string; hole: Hole }[] = [];
  for (const h of holes) {
    // 认得慢的洞带着漏认的帧（自动加 alts 用），不和别的洞合并
    if (!h.rule || !h.frames.length || h.kind === "slow") {
      out.push(h);
      continue;
    }
    const hash = h.hash;
    if (!hash) {
      out.push(h);
      continue;
    }
    const same = clusters.find((c) => c.rule === h.rule && hamming(c.hash, hash) <= MERGE_HASH_DIST);
    if (!same) {
      clusters.push({ rule: h.rule, hash, hole: h });
      out.push(h);
      continue;
    }
    same.hole.count += h.count;
    for (const f of h.frames) {
      if (same.hole.frames.length >= MAX_FRAMES) break;
      if (!same.hole.frames.some((x) => x.ref === f.ref)) same.hole.frames.push(f);
    }
    if (!same.hole.detail.includes(h.title)) same.hole.detail += `\n同类问题（自动合并）：${h.title}`;
    same.hole.title = `规则「${h.rule}」的问题`;
  }
  return out;
}

/** 跨轮认洞要用的几样（修复记录里存这些） */
export type HoleId = Pick<Hole, "kind" | "key" | "rule" | "hash">;

/**
 * 两个洞（不同轮里的）是不是同一个。key 一样当然是；
 * 交给 AI 的洞 key 里带着 AI 现起的画面名，同一个画面每局叫法不一样，所以再看首帧指纹：
 * 指纹相近（和同一轮里合并同类画面的标准一样），而且涉及的规则不冲突，也算同一个。
 */
export function sameHole(a: HoleId, b: HoleId): boolean {
  if (a.kind !== b.kind) return false;
  if (a.key === b.key) return true;
  if (a.kind !== "ai" || !a.hash || !b.hash) return false;
  if (a.rule && b.rule && a.rule !== b.rule) return false;
  return hamming(a.hash, b.hash) <= MERGE_HASH_DIST;
}

/**
 * 这一步点的那块变了多少：新的局记在 json 的 local 里；老的局没有，用这一帧和下一帧的截图现算。
 * 算不了（不是点击、没有下一帧）返回 null
 */
async function localChange(dir: string, n: number, j: Json): Promise<number | null> {
  if (typeof j.local === "number") return j.local;
  const box = Array.isArray(j.script?.box) ? (j.script.box as [number, number, number, number]) : null;
  const x = j.record?.x;
  const y = j.record?.y;
  if (!box && (typeof x !== "number" || typeof y !== "number")) return null;
  const region = Array.isArray(j.script?.region) ? (j.script.region as [number, number, number, number]) : tapRegion({ box, x, y });
  const id = (k: number) => join(dir, `${String(k).padStart(4, "0")}.png`);
  try {
    return await regionDiff(await readFile(id(n)), await readFile(id(n + 1)), region);
  } catch {
    return null;
  }
}

export async function detectHoles(app: string, goal: string, runDirs: string[]): Promise<Detection> {
  const groups = new Map<string, Group>();
  const runs: TrainRun[] = [];
  /** 每局原始的 run.json（找没用上的规则），和它的脚本结束方式 */
  const raws: Json[] = [];

  /** 取（或建）一个漏洞组 */
  const groupOf = (hole: Omit<Hole, "frames" | "count">): Group => {
    let g = groups.get(hole.key);
    if (!g) {
      g = { hole: { ...hole, frames: [], count: 0 }, frames: [] };
      groups.set(hole.key, g);
    }
    return g;
  };
  const pushFrame = (g: Group, frame: HoleFrame) => {
    if (g.frames.length < MAX_FRAMES && !g.frames.some((f) => f.ref === frame.ref)) g.frames.push(frame);
  };
  /** 记一次漏洞；给了 frame 就同时留这张截图 */
  const add = (hole: Omit<Hole, "frames" | "count">, frame?: HoleFrame) => {
    const g = groupOf(hole);
    g.hole.count += 1;
    if (frame) pushFrame(g, frame);
  };
  /** 只留截图，不算一次漏洞（脚本结束、整局失败：一次问题附几帧） */
  const addFrames = (hole: Omit<Hole, "frames" | "count">, frames: HoleFrame[]) => {
    const g = groupOf(hole);
    for (const f of frames) pushFrame(g, f);
  };

  // 认得慢要在漏认的帧上重新比模板（用现在的模板）
  const tpl = await Templates.load(templatesDir(autoScriptDir(app))).catch(() => null);

  for (const dir of runDirs) {
    const name = basename(dir);
    const run = await readJson(join(dir, "run.json"));
    raws.push(run);
    const frames = await framesOf(dir);
    const ok = typeof run?.stopReason === "string" && run.stopReason.startsWith("成功");
    const scriptAi = (run?.goalSteps ?? []).filter((s: Json) => s.hasScript).reduce((n: number, s: Json) => n + (s.llmCalls ?? 0), 0);
    runs.push({
      dir,
      name,
      ok,
      stopReason: run?.stopReason || "没有 run.json（可能中途退出）",
      clean: ok && scriptAi === 0,
      llmCalls: run?.llmCalls ?? 0,
      costUsd: run?.costUsd ?? 0,
      minutes: run?.minutes ?? 0,
      steps: run?.steps ?? 0,
    });

    /** 这一帧的引用（截图、标注图） */
    const refOf = async (n: number): Promise<HoleFrame> => {
      const id = String(n).padStart(4, "0");
      const png = join(dir, `${id}.png`);
      const mark = join(dir, `${id}.mark.png`);
      return { ref: `${name}/${id}`, frame: n, png, mark: (await exists(mark)) ? mark : null };
    };

    // ── 交给了 AI 的帧 ──
    for (const st of run?.goalSteps ?? []) {
      if (!st.hasScript) continue;
      for (const f of st.aiFrames ?? []) {
        const j = frames.get(f.frame);
        const why = f.why || "脚本没接住";
        const ai = aiActionText(j);
        const rule = /按规则「(.+?)」/.exec(why)?.[1];
        add(
          {
            kind: "ai",
            key: `ai|${f.screen}|${why}`,
            title: `交给 AI：${f.screen}`,
            detail: `为什么交给 AI：${why}\nAI 当时做了什么：${ai}`,
            ...(rule ? { rule } : {}),
          },
          { ...(await refOf(f.frame)), why, ai },
        );
      }
    }

    // ── 命中了规则但画面没变：同一条规则至少 3 次不动才算，单次抖动不算 ──
    const noChange = new Map<string, number[]>();
    for (const [n, j] of frames) {
      if (j?.auto !== "script" || typeof j.diff !== "number" || j.diff >= NO_CHANGE) continue;
      // 整屏没怎么变，但点的那块变了（开盲盒、勾选框）：点中了，不是漏洞
      if (responded(j.diff, await localChange(dir, n, j))) continue;
      const rule = j.script?.rule ?? j.script?.label ?? "（脚本）";
      const list = noChange.get(rule) ?? [];
      list.push(n);
      noChange.set(rule, list);
    }
    for (const [rule, nums] of noChange) {
      if (nums.length < 3) continue;
      for (const n of nums) {
        const j = frames.get(n)!;
        add(
          {
            kind: "no-change",
            key: `no-change|${rule}`,
            title: `规则「${rule}」点了没反应`,
            detail: `脚本按规则「${rule}」点了 ${j.record?.action ?? j.action?.type ?? "一下"}，画面只变化 ${pct(j.diff)}。可能点歪了、模板阈值太松，或者这个画面该换一条规则。`,
            rule,
          },
          await refOf(n),
        );
      }
    }

    // ── 认得慢：模板最后认出来了，但前面几帧同一个画面上差一点没认出（动画相位不同），中间被别的规则接住、点了没反应 ──
    if (tpl) {
      const nums = [...frames.keys()].sort((a, b) => a - b);
      for (const n of nums) {
        const j = frames.get(n);
        const tname: unknown = j?.script?.template;
        if (j?.auto !== "script" || typeof tname !== "string" || !tpl.has(tname) || !Array.isArray(j.script.box)) continue;
        if (frames.get(n - 1)?.script?.template === tname) continue; // 只看连续认出的第一帧
        const [bx, by, bw, bh] = j.script.box as number[];
        const hx = bx + bw / 2;
        const hy = by + bh / 2;
        const threshold = tpl.def(tname).threshold;
        const misses: SlowInfo["misses"] = [];
        for (let k = n - 1; k >= Math.max(0, n - SLOW_LOOKBACK); k--) {
          const p = frames.get(k);
          if (!p || p.script?.template === tname) break;
          if (typeof p.diff === "number" && p.diff > SLOW_SAME_SCREEN) break; // 这一帧之后画面大变：不是同一个画面了
          // 别的规则在这帧点了有反应（对话翻页）：这一帧本来就该它管，不是漏认
          if (typeof p.diff === "number" && p.diff >= NO_CHANGE) {
            const local = await localChange(dir, k, p);
            if (local === null || local >= SLOW_STUCK_LOCAL) break;
          }
          const png = join(dir, `${String(k).padStart(4, "0")}.png`);
          let best: { diff: number; cx: number; cy: number; x: number; y: number; w: number; h: number } | undefined;
          try {
            const img = await tpl.image(await readFile(png));
            try {
              best = tpl.search(img, tname, { threshold: Infinity })[0];
            } finally {
              img.delete();
            }
          } catch {
            break;
          }
          // 认出来了却没用它（更前面的规则先接住）是顺序问题，不算认得慢；差太多、位置不对就不是这个画面
          if (!best || best.diff <= threshold || best.diff > threshold * SLOW_MISS_RATIO) break;
          if (Math.hypot(best.cx - hx, best.cy - hy) > SLOW_NEAR_PX) break;
          misses.unshift({ ref: `${name}/${String(k).padStart(4, "0")}`, png, diff: best.diff, box: [best.x, best.y, best.w, best.h] });
        }
        if (misses.length < SLOW_MIN_MISSES) continue;
        const rule = j.script?.rule ?? j.script?.label;
        const hole = {
          kind: "slow" as const,
          key: `slow|${tname}`,
          title: `模板「${tname}」认得慢`,
          detail:
            `规则「${rule}」用的模板「${tname}」（阈值 ${threshold}）最后认出来了，但前面同一个画面上漏认了：` +
            `${misses.map((m) => `${m.ref} 差 ${m.diff}`).join("、")}，那几帧被别的规则接住、点了没反应（卡着）。` +
            `多半是动画（呼吸、闪光、缩放），模板只截了一个相位：把漏认帧上的同一块加成 alts，别放宽阈值。`,
          ...(rule ? { rule } : {}),
        };
        const g = groupOf(hole);
        g.hole.slow ??= { template: tname, threshold, misses: [] };
        for (const m of misses) {
          g.hole.count += 1;
          if (g.hole.slow.misses.length < SLOW_MAX_MISSES) g.hole.slow.misses.push(m);
          pushFrame(g, await refOf(Number(m.ref.slice(-4))));
        }
      }
    }

    // ── 脚本怎么结束的 ──
    for (const st of run?.script?.steps ?? []) {
      if (!/^(走完了|出错)/.test(st.end)) continue;
      const tail = [...frames.entries()]
        .filter(([, j]) => j?.auto === "script" && (!st.goalStep || j.goalStep === st.goalStep))
        .map(([n]) => n)
        .slice(-TAIL_FRAMES);
      const hole = {
        kind: "ended" as const,
        key: `ended|${st.end}`,
        title: st.end.startsWith("出错") ? "脚本出错" : "脚本走完了，成功条件还没满足",
        detail: `脚本「${st.goalStep}」${st.end}。之后画面交给 AI 了，说明脚本还缺后面的规则。`,
      };
      add(hole);
      addFrames(
        hole,
        await Promise.all(tail.map((n) => refOf(n))),
      );
    }

    // ── 整局没成功 ──
    if (!ok) {
      const tail = [...frames.entries()]
        .filter(([, j]) => j?.auto === "script" || j?.decision)
        .map(([n]) => n)
        .slice(-MAX_FRAMES);
      const hole = {
        kind: "fail" as const,
        key: `fail|${runs[runs.length - 1].stopReason}`,
        title: `整局没成功：${runs[runs.length - 1].stopReason}`,
        detail: `这一局${runs[runs.length - 1].stopReason}，${runs[runs.length - 1].llmCalls} 次 AI 调用、${runs[runs.length - 1].steps} 步。看最后几帧脚本在做什么。`,
      };
      // 一局失败算一次，尾帧只是附图（不然一局记成好几次，排序时永远在最前）
      add(hole);
      addFrames(
        hole,
        await Promise.all(tail.map((n) => refOf(n))),
      );
    }
  }

  // ── 一次都没用上的规则（要看脚本定义了什么） ──
  const defined = new Set<string>();
  try {
    const scripts = await loadScript(goalScriptDir(app, goal), goal);
    for (const fn of scripts?.values() ?? [])
      for (const r of (fn as unknown as { rules?: { name: string }[] }).rules ?? []) if (r.name !== UNKNOWN_RULE) defined.add(r.name);
  } catch {
    // 脚本加载不了：脚本结束那一条会报出来，这里不重复报
  }
  const used = new Set<string>();
  for (const run of raws) for (const st of run?.script?.steps ?? []) for (const n of Object.keys(st.rules ?? {})) used.add(n);
  const unused = [...defined].filter((n) => !used.has(n));
  if (unused.length) {
    add({
      kind: "unused",
      key: "unused",
      title: `${unused.length} 条规则一次都没用上`,
      detail: `${unused.join("、")}\n可能是阈值太紧、画面没出现过，或者条件（when）一直不成立。不一定要改：确定用不上的才动。`,
    });
  }

  const found = [...groups.values()].map((g): Hole => ({ ...g.hole, frames: g.frames }));
  for (const h of found) {
    if (!h.frames.length) continue;
    try {
      h.hash = await dhash(await readFile(h.frames[0].png));
    } catch {
      // 截图读不了：没有指纹，不合并、跨轮只按 key 认
    }
  }
  const merged = mergeByRule(mergeByScreen(found));
  const holes = merged.sort((a, b) => holeScore(b) - holeScore(a) || b.count - a.count || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  return { runs, holes };
}

export function formatHole(h: Hole, i: number): string {
  const where = h.frames.length ? `；帧：${h.frames.map((f) => f.ref).join("、")}` : "";
  return `${i + 1}. [${KIND_TEXT[h.kind]}] ${h.title}（${h.count} 次${where}）\n   ${h.detail.split("\n").join("\n   ")}`;
}

export function formatHoles(holes: Hole[]): string {
  return holes.length ? holes.map(formatHole).join("\n") : "没有漏洞";
}

/** 这一轮最后连续几局是干净的（成功、没调用 AI） */
export function trailingClean(runs: TrainRun[]): number {
  let n = 0;
  for (let i = runs.length - 1; i >= 0 && runs[i].clean; i--) n += 1;
  return n;
}
