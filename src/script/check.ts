/**
 * 自动脚本的检查：在录像上空跑脚本并和录像里实际的动作比对（dry），按 plan.json 检查模板认得对不对（scanExpect）。
 * 不开浏览器、不调用模型。命令行是 npm run g -- template dry / scan --expect（tool.ts），以后 author、train 当工具用。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import type { Action } from "../browser.js";
import { loadConfig } from "../config.js";
import type { Frame } from "../frames.js";
import { Guides } from "../guide.js";
import { autoScriptDir, goalScriptDir, ROOT_DIR } from "../paths.js";
import { Game, ScriptStop, type Host } from "./game.js";
import type { Case } from "../train/cases.js";
import { loadScript } from "./load.js";
import { UNKNOWN_RULE } from "./rules.js";
import { Templates, templatesDir } from "./templates.js";

// ───────────── 录像的帧 ─────────────

/** 录像里的一帧：截图和这一帧实际做的动作 */
export interface RunFrame {
  /** 「局目录名/NNNN」 */
  id: string;
  png: string;
  /** 分步目标的步骤 id（没有就是 null） */
  goalStep: string | null;
  /** 这一帧实际做的动作（视口 CSS 像素）；没有 json 时 null */
  action: Action | null;
  /** 谁做的：human、script、guide、ai… */
  by: string;
  json: Record<string, any> | null;
}

/** 局的目录展开成里面的 NNNN.png（不含 .mark.png）和对应的 json；单张截图原样 */
export async function runFrames(paths: string[]): Promise<RunFrame[]> {
  const out: RunFrame[] = [];
  for (const p of paths) {
    const files = (await stat(p)).isDirectory()
      ? (await readdir(p))
          .filter((f) => /^\d{4}\.png$/.test(f))
          .sort()
          .map((f) => join(p, f))
      : [p];
    for (const png of files) {
      const json = await readFile(png.replace(/\.png$/, ".json"), "utf8")
        .then((s) => JSON.parse(s) as Record<string, any>)
        .catch(() => null);
      out.push({
        id: `${basename(dirname(png))}/${basename(png, ".png")}`,
        png,
        goalStep: json?.goalStep ?? null,
        action: json?.action ?? null,
        by: json?.source ?? json?.auto ?? (json?.decision ? "ai" : "?"),
        json,
      });
    }
  }
  return out;
}

// ───────────── 空跑比对 ─────────────

/** 脚本在这一帧做了什么 */
export type ScriptMove =
  | { kind: "act"; action: Action; label: string; rule: string | null; box: [number, number, number, number] | null }
  | { kind: "ai"; why: string }
  /** 看了这一帧但没动手（等待、认不出），rules 是这期间用到的规则 */
  | { kind: "wait"; rules: string[] }
  /** 脚本已经结束（走完、停下、出错） */
  | { kind: "ended" };

/** 可选：plan.json 里标成人多做的操作，不计入对上率；没有动作：这一帧录像里没动作，也不计入 */
export type Verdict = "对上" | "位置不同" | "动作不同" | "脚本没点" | "交给 AI" | "脚本已结束" | "可选" | "没有动作";

export interface FrameResult {
  frame: string;
  /** 录像里实际的动作（截图像素） */
  real: Action | null;
  by: string;
  script: ScriptMove;
  verdict: Verdict;
  /** 点击位置相差多少（截图像素） */
  dist?: number;
  /** plan.json 里这一帧属于哪个画面 */
  screen?: string;
}

export interface DryStep {
  step: string;
  /** 没有这一步的脚本 */
  noScript?: boolean;
  frames: FrameResult[];
  /** 脚本怎么结束的 */
  end: string;
  ruleHits: Record<string, number>;
}

export interface DryResult {
  app: string;
  goal: string;
  tolerance: number;
  /** 按哪份 plan.json 判（没有就只和录像里实际的动作比） */
  plan: string | null;
  steps: DryStep[];
  /** 有动作的帧里对上了几帧 */
  matched: number;
  total: number;
  counts: Partial<Record<Verdict, number>>;
}

/** 空跑时同一帧上最多轮询几次（g.peek），再多就换下一帧 */
const MAX_POLLS = 200;

/** 点击位置差多少算对上（截图像素）；点在模板框里（向外放宽同样多）也算 */
export const DEFAULT_TOLERANCE = 60;

const scaled = (a: Action, s: number): Action => {
  const r = { ...a } as Record<string, unknown>;
  for (const k of ["x", "y", "toX", "toY"]) if (typeof r[k] === "number") r[k] = Math.round((r[k] as number) * s);
  return r as unknown as Action;
};

const isTap = (a: Action) => a.type === "click" || a.type === "repeat" || a.type === "press";

const inArea = (a: Action, b: [number, number, number, number]) => {
  const p = a as { x: number; y: number };
  return p.x >= b[0] && p.x <= b[0] + b[2] && p.y >= b[1] && p.y <= b[1] + b[3];
};

/** 录像里的动作和脚本的动作（都是截图像素）比 */
function judge(real: Action, move: ScriptMove & { kind: "act" }, tol: number): { verdict: Verdict; dist?: number } {
  const a = move.action;
  const p = real as { x?: number; y?: number; toX?: number; toY?: number; key?: string };
  const q = a as { x?: number; y?: number; toX?: number; toY?: number; key?: string };
  if (isTap(real) && isTap(a)) {
    const dist = Math.round(Math.hypot(p.x! - q.x!, p.y! - q.y!));
    const b = move.box;
    const inBox = b && p.x! >= b[0] - tol && p.x! <= b[0] + b[2] + tol && p.y! >= b[1] - tol && p.y! <= b[1] + b[3] + tol;
    return { verdict: dist <= tol || inBox ? "对上" : "位置不同", dist };
  }
  if (real.type === "drag" && a.type === "drag") {
    const dist = Math.round(Math.hypot(p.x! - q.x!, p.y! - q.y!));
    const end = Math.hypot(p.toX! - q.toX!, p.toY! - q.toY!);
    return { verdict: dist <= tol && end <= tol * 2 ? "对上" : "位置不同", dist };
  }
  if (real.type === "key" && a.type === "key") return { verdict: p.key === q.key ? "对上" : "动作不同" };
  return { verdict: "动作不同" };
}

/**
 * 空跑：把录像的帧按顺序当成画面喂给脚本，看脚本每一帧要做什么，和录像里这一帧实际做的动作比。
 *
 * 换帧的规则（录像里每一帧都是做了一个动作的那一刻）：
 * - 脚本做了一个动作 → 记到当前帧，换下一帧（同一条规则里连着点几下，就依次对应后面几帧）
 * - 交给 AI → 记到当前帧，换下一帧
 * - 看过当前帧没动手又来看（g.look：等待、认不出）→ 当前帧记"脚本没点"，换下一帧
 * - 轮询（g.peek、g.waitFor）不换帧：时间用虚拟时钟（g.sleep 往前拨），等到超时就是"录像里这一帧上没等到"
 * 画面不会因为脚本的动作而变，所以只能看"每个画面脚本认成什么、打算点哪里"，证明不了真能走通。
 *
 * 有 plan.json（默认读 autoscripts/<app>/<goal>/plan.json）时按它判：人多做的帧（optional）不计入；
 * 画面写了 tapAreas 的，点在任一区域里就算对上（"点哪张卡都行"）；写了 wait 的，脚本没点也算对上。其余和录像里实际的动作比。
 */
export async function dry(
  app: string,
  goal: string,
  dirs: string[],
  opts: { step?: string; tolerance?: number; plan?: string | null; log?: (line: string) => void; fresh?: boolean; /** 开跑时的脚本状态（盖在初始状态上） */ state?: object } = {},
): Promise<DryResult> {
  const tol = opts.tolerance ?? DEFAULT_TOLERANCE;
  const config = await loadConfig(app, goal);
  const scale = config.browser.scale;
  const scripts = await loadScript(goalScriptDir(app, goal), goal, { fresh: opts.fresh });
  const all = await runFrames(dirs);
  const templates = await Templates.load(templatesDir(autoScriptDir(app)));
  const guides = await Guides.load(join(autoScriptDir(app), "guides"));
  const shot = { width: config.browser.viewport.width * scale, height: config.browser.viewport.height * scale };
  const log = opts.log ?? (() => {});
  const planPath = opts.plan === undefined ? join(goalScriptDir(app, goal), "plan.json") : opts.plan;
  const plan = planPath ? await readPlan(planPath).catch((err) => (opts.plan ? Promise.reject(err) : null)) : null;
  const screenOf = new Map<string, PlanScreen>();
  const optional = new Set<string>();
  if (plan) {
    for (const sc of plan.screens) for (const f of sc.frames) screenOf.set(frameId(plan, f), sc);
    for (const o of plan.optional ?? []) for (const f of o.frames) optional.add(frameId(plan, f));
  }
  const stepIds = opts.step ? [opts.step] : config.steps.map((s) => s.id);
  const single = config.steps.length === 1;
  const steps: DryStep[] = [];

  for (const stepId of stepIds) {
    const frames = all.filter((f) => single || !f.goalStep || f.goalStep === stepId);
    const fn = scripts?.get(stepId);
    const results: FrameResult[] = [];
    const real = (f: RunFrame) => (f.action ? scaled(f.action, scale) : null);
    if (!fn) {
      for (const f of frames) results.push({ frame: f.id, real: real(f), by: f.by, script: { kind: "ended" }, verdict: f.action ? "脚本已结束" : "没有动作" });
      steps.push({ step: stepId, noScript: true, frames: results, end: "没有这一步的脚本", ruleHits: {} });
      continue;
    }

    let i = -1;
    let presented = false;
    let cur: Frame | null = null;
    let snapshot = new Map<string, number>();
    let g!: Game;
    const record = (move: ScriptMove) => {
      const f = frames[i];
      const r = real(f);
      const sc = screenOf.get(f.id);
      const base = { frame: f.id, real: r, by: f.by, script: move, ...(sc ? { screen: sc.name } : {}) };
      let res: FrameResult;
      if (!r) res = { ...base, verdict: "没有动作" };
      else if (optional.has(f.id)) res = { ...base, verdict: "可选" };
      else if (move.kind === "act" && sc?.tapAreas && isTap(move.action) && sc.tapAreas.some((b) => inArea(move.action, b))) res = { ...base, verdict: "对上" };
      else if (move.kind === "wait" && sc?.wait) res = { ...base, verdict: "对上" };
      else if (move.kind === "act") res = { ...base, ...judge(r, move, tol) };
      else res = { ...base, verdict: move.kind === "ai" ? "交给 AI" : move.kind === "wait" ? "脚本没点" : "脚本已结束" };
      results.push(res);
      log(formatFrame(res));
      i += 1;
      presented = false;
    };
    const rulesSince = () => {
      const r = [...g.ruleHits].filter(([n, c]) => c > (snapshot.get(n) ?? 0)).map(([n]) => n);
      return g.rule && !r.includes(g.rule) ? [...r, g.rule] : r;
    };
    let clock = 0;
    /** 同一帧上轮询了几次（防止脚本没有超时地一直轮询） */
    let polls = 0;
    const present = async (advance: boolean): Promise<Frame> => {
      if (i < 0) i = 0;
      else if (presented && i < frames.length) {
        if (!advance && ++polls < MAX_POLLS) return cur!;
        record({ kind: "wait", rules: rulesSince() });
      }
      polls = 0;
      const f = frames[Math.min(i, frames.length - 1)];
      if (i < frames.length) {
        presented = true;
        snapshot = new Map(g.ruleHits);
      }
      cur = { png: await sharp(f.png).png().toBuffer(), width: shot.width, height: shot.height, view: config.browser.viewport, stable: true, ms: 0, frames: 1, curve: [] };
      return cur;
    };
    const host: Host = {
      scale,
      frame: () => cur!,
      settle: () => present(true),
      grab: () => present(false),
      act: async (a, label, info) => {
        const inf = info as { rule?: string; box?: [number, number, number, number] };
        if (i >= 0 && i < frames.length) record({ kind: "act", action: scaled(a, scale), label, rule: inf.rule ?? null, box: inf.box ?? null });
        return { diff: 0.5 };
      },
      ai: async (why) => {
        if (i >= 0 && i < frames.length) record({ kind: "ai", why });
      },
      stop: () => (i >= frames.length ? "帧用完了" : null),
      level: () => null,
      wait: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      log: () => {},
      templates,
      guides,
    };
    g = new Game(host);
    g.seedState = opts.state ?? null;
    let end: string;
    try {
      await fn(g);
      end = "脚本走完了";
    } catch (err) {
      end = err instanceof ScriptStop ? `停下：${err.reason}` : `出错：${(err as Error).message}`;
    }
    if (presented && i < frames.length) record({ kind: "wait", rules: rulesSince() });
    while (i >= 0 && i < frames.length) record({ kind: "ended" });
    steps.push({ step: stepId, frames: results, end, ruleHits: Object.fromEntries(g.ruleHits) });
  }

  const counts: Partial<Record<Verdict, number>> = {};
  let matched = 0;
  let total = 0;
  for (const s of steps)
    for (const f of s.frames) {
      counts[f.verdict] = (counts[f.verdict] ?? 0) + 1;
      if (f.verdict === "没有动作" || f.verdict === "可选") continue;
      total += 1;
      if (f.verdict === "对上") matched += 1;
    }
  return { app, goal, tolerance: tol, plan: plan ? relative(ROOT_DIR, resolve(planPath!)) : null, steps, matched, total, counts };
}

const actText = (a: Action): string => {
  const p = a as { x?: number; y?: number; toX?: number; toY?: number; key?: string };
  if (a.type === "drag") return `drag(${p.x},${p.y}→${p.toX},${p.toY})`;
  if (a.type === "key") return `key(${p.key})`;
  if ("x" in a) return `${a.type}(${p.x},${p.y})`;
  return a.type;
};

export function formatFrame(r: FrameResult): string {
  const real = r.real ? `${r.by} ${actText(r.real)}` : `${r.by} —`;
  const s = r.script;
  const what =
    s.kind === "act"
      ? `「${s.rule ?? s.label}」${actText(s.action)}${r.dist !== undefined ? ` 差 ${r.dist}` : ""}`
      : s.kind === "ai"
        ? `交给 AI：${s.why}`
        : s.kind === "wait"
          ? `没点${s.rules.length ? `（${s.rules.join("、")}）` : ""}`
          : "脚本已结束";
  const mark = r.verdict === "对上" ? "✓" : r.verdict === "没有动作" || r.verdict === "可选" ? "·" : "✗";
  return `${r.frame}  ${mark} ${r.verdict.padEnd(4, "　")}  ${r.screen ? `[${r.screen}] ` : ""}实际 ${real.padEnd(22)}  脚本 ${what}`;
}

export function formatDry(r: DryResult): string {
  const lines: string[] = [];
  for (const s of r.steps) {
    const hits = Object.entries(s.ruleHits)
      .sort((a, b) => b[1] - a[1])
      .map(([n, c]) => `${n} ×${c}`)
      .join("、");
    lines.push(`步骤 ${s.step}：${s.noScript ? "没有脚本" : s.end}${hits ? `；规则用了几次：${hits}` : ""}`);
  }
  const pct = r.total ? Math.round((r.matched / r.total) * 100) : 0;
  const other = Object.entries(r.counts)
    .filter(([v]) => v !== "对上" && v !== "没有动作" && v !== "可选")
    .map(([v, c]) => `${v} ${c}`)
    .join("、");
  const how = r.plan ? `按 ${r.plan} 判，其余点击相差 ${r.tolerance} 像素以内或点在模板框附近算对上` : `没有 plan.json，点击相差 ${r.tolerance} 像素以内或点在模板框附近算对上`;
  const opt = r.counts["可选"] ? `；人多做的 ${r.counts["可选"]} 帧不算` : "";
  lines.push(`对上 ${r.matched}/${r.total}（${pct}%，${how}）${other ? `；${other}` : ""}${opt}`);
  return lines.join("\n");
}

// ───────────── plan.json ─────────────

const Box = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const FrameRef = z.union([z.number().int().positive(), z.string()]);

export const PlanScreenSchema = z
  .object({
    name: z.string().min(1).describe("画面名"),
    frames: z.array(FrameRef).min(1).describe('属于这个画面的帧：数字是 demos[0] 的帧号；"<局目录名>/NNNN" 指别的局'),
    templates: z.array(z.string()).optional().describe("这个画面的每一帧都看得到的模板（应该认出）；别的画面的帧上不应该认出"),
    maybe: z.array(z.string()).optional().describe("这个画面有时看得到、有时看不到的模板：认没认出都不算错"),
    what: z.string().optional().describe("怎么认出这个画面（给人看）"),
    do: z.string().optional().describe("在这个画面上做什么（给人看）"),
    tapAreas: z
      .array(Box)
      .optional()
      .describe('点这些区域（截图像素 [x, y, w, h]）里任何位置都算做对了，比如"三张技能卡点哪张都行"；不写就和录像里实际点的位置比'),
    wait: z.boolean().optional().describe("这个画面不用点、等着就行：dry 时脚本没点也算对上"),
  })
  .strict();

/** author 第 1 段"读局"的产出（给程序用的部分；给人看的在 plan.md） */
export const PlanSchema = z
  .object({
    demos: z.array(z.string()).min(1).describe("依据的局（相对仓库根）"),
    screens: z.array(PlanScreenSchema).min(1),
    optional: z
      .array(z.object({ frames: z.array(FrameRef).min(1), why: z.string() }).strict())
      .optional()
      .describe("录像里人多做的操作（探索、误点、可做可不做），脚本不用跟：dry 不计入对上率"),
  })
  .strict();

export type Plan = z.infer<typeof PlanSchema>;
export type PlanScreen = z.infer<typeof PlanScreenSchema>;

export async function readPlan(path: string): Promise<Plan> {
  const r = PlanSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
  if (!r.success) throw new Error(`${path} 格式不对：${z.prettifyError(r.error)}`);
  return r.data;
}

export interface Coverage {
  /** 录像里有动作、却没归到任何画面（也不在 optional 里）的帧 */
  unlabeled: string[];
  /** 归到了好几个画面的帧 */
  duplicated: string[];
  /** plan 里写了、录像里没有的帧 */
  missingFrames: string[];
}

/** plan 有没有把录像里每个有动作的帧都归好（不看模板） */
export async function planCoverage(plan: Plan): Promise<Coverage & { frames: RunFrame[]; screenOf: Map<string, PlanScreen[]>; optionalIds: Set<string> }> {
  const frames = await runFrames(plan.demos.map((d) => resolve(ROOT_DIR, d)));
  const byId = new Set(frames.map((f) => f.id));
  const screenOf = new Map<string, PlanScreen[]>();
  const missingFrames: string[] = [];
  for (const s of plan.screens)
    for (const f of s.frames) {
      const id = frameId(plan, f);
      if (!byId.has(id)) missingFrames.push(id);
      screenOf.set(id, [...(screenOf.get(id) ?? []), s]);
    }
  const optionalIds = new Set((plan.optional ?? []).flatMap((o) => o.frames.map((f) => frameId(plan, f))));
  for (const id of optionalIds) if (!byId.has(id)) missingFrames.push(id);
  return {
    frames,
    screenOf,
    optionalIds,
    unlabeled: frames.filter((f) => f.action && !screenOf.has(f.id) && !optionalIds.has(f.id)).map((f) => f.id),
    duplicated: [...screenOf].filter(([, s]) => s.length > 1).map(([id, s]) => `${id}（${s.map((x) => x.name).join("、")}）`),
    missingFrames,
  };
}

export function formatCoverage(c: Coverage): string {
  const lines: string[] = [];
  if (c.unlabeled.length) lines.push(`有动作、没归到画面（也不在 optional 里）的帧：${c.unlabeled.join(" ")}`);
  if (c.duplicated.length) lines.push(`归到了好几个画面的帧：${c.duplicated.join(" ")}`);
  if (c.missingFrames.length) lines.push(`plan 里写了、录像里没有的帧：${c.missingFrames.join(" ")}`);
  return lines.join("\n");
}

const frameId = (plan: Plan, f: number | string): string =>
  typeof f === "number" ? `${basename(plan.demos[0])}/${String(f).padStart(4, "0")}` : f.includes("/") ? f : `${basename(plan.demos[0])}/${f.padStart(4, "0")}`;

export interface TemplateCheck {
  name: string;
  threshold: number;
  /** 应该认出的帧数、没认出的（帧和像素差） */
  expected: number;
  missed: { frame: string; diff: number }[];
  /** 不该认出却认出了的 */
  wrong: { frame: string; diff: number }[];
  /** 应该认出的帧里最大的差、不该认出的帧里最小的差：前者小于后者时，阈值取两者之间都行 */
  maxExpected: number | null;
  minOther: number | null;
  /** plan 里没有画面用到它（别的目标的、train 新截的）：不判漏认错认，只记它在演示的哪些帧上认出了 */
  unreferenced?: boolean;
  seen?: { frame: string; diff: number }[];
}

export interface ScanExpectResult {
  templates: TemplateCheck[];
  /** plan 里写了、templates.json 里没有的模板 */
  unknownTemplates: string[];
  /** 录像里有动作、却没归到任何画面的帧 */
  unlabeled: string[];
  /** 归到了好几个画面的帧 */
  duplicated: string[];
  /** plan 里写了、录像里没有的帧 */
  missingFrames: string[];
  /** 只写在 maybe 里的模板 */
  maybeOnly: string[];
}

/** 按 plan.json 检查模板：每个模板应该在哪些帧认出、哪些帧认不出 */
export async function scanExpect(app: string, plan: Plan, names?: string[]): Promise<ScanExpectResult> {
  const t = await Templates.load(templatesDir(autoScriptDir(app)));
  const { frames, screenOf, unlabeled, duplicated, missingFrames } = await planCoverage(plan);
  const known = new Set(t.names);
  const used = new Set(plan.screens.flatMap((s) => [...(s.templates ?? []), ...(s.maybe ?? [])]));
  const unknownTemplates = [...used].filter((n) => !known.has(n));
  const check = (names ?? t.names).filter((n) => known.has(n));
  const res = new Map<string, TemplateCheck>(
    check.map((n) => [
      n,
      { name: n, threshold: t.def(n).threshold, expected: 0, missed: [], wrong: [], maxExpected: null, minOther: null, ...(used.has(n) ? {} : { unreferenced: true, seen: [] }) },
    ]),
  );
  for (const f of frames) {
    const screens = screenOf.get(f.id);
    if (!screens) continue;
    const img = await t.image(await sharp(f.png).png().toBuffer());
    for (const n of check) {
      const r = res.get(n)!;
      const diff = t.search(img, n, { threshold: Infinity })[0]?.diff ?? Infinity;
      if (r.unreferenced) {
        // plan 没提到的模板在演示上认出来不算错：对不对由空跑和用例管
        if (diff <= r.threshold) r.seen!.push({ frame: f.id, diff });
        continue;
      }
      const want = screens.some((s) => s.templates?.includes(n));
      if (!want && screens.some((s) => s.maybe?.includes(n))) continue;
      if (want) {
        r.expected += 1;
        r.maxExpected = Math.max(r.maxExpected ?? 0, diff);
        if (diff > r.threshold) r.missed.push({ frame: f.id, diff });
      } else {
        r.minOther = Math.min(r.minOther ?? Infinity, diff);
        if (diff <= r.threshold) r.wrong.push({ frame: f.id, diff });
      }
    }
    img.delete();
  }
  return {
    templates: [...res.values()],
    unknownTemplates,
    unlabeled,
    duplicated,
    missingFrames,
    maybeOnly: [...new Set(plan.screens.flatMap((s) => s.maybe ?? []))].filter((n) => !plan.screens.some((s) => s.templates?.includes(n))),
  };
}

export function formatScanExpect(r: ScanExpectResult): string {
  const lines: string[] = [];
  const maybeOnly = new Set(r.maybeOnly);
  const fmt = (l: { frame: string; diff: number }[]) => l.map((x) => `${x.frame}(${Number.isFinite(x.diff) ? x.diff : "-"})`).join(" ");
  let bad = 0;
  for (const c of r.templates) {
    const range =
      c.maxExpected === null
        ? maybeOnly.has(c.name)
          ? "只写在 maybe 里，不检查"
          : `plan 里没有画面用到它，不检查${c.seen?.length ? `（在演示上认出 ${c.seen.length} 帧：${fmt(c.seen)}）` : ""}`
        : c.minOther === null || c.maxExpected < c.minOther
          ? `阈值取 ≥ ${c.maxExpected}${c.minOther === null ? "" : ` 且 < ${c.minOther}`} 都行`
          : `分不开：应该认出的最大差 ${c.maxExpected}，不该认出的最小差 ${c.minOther}`;
    const ok = !c.missed.length && !c.wrong.length;
    if (!ok) bad += 1;
    lines.push(`${ok ? "✓" : "✗"} ${c.name}（阈值 ${c.threshold}）：应该认出 ${c.expected} 帧；${range}`);
    if (c.missed.length) lines.push(`    漏认 ${c.missed.length}：${fmt(c.missed)}`);
    if (c.wrong.length) lines.push(`    错认 ${c.wrong.length}：${fmt(c.wrong)}`);
  }
  if (r.unknownTemplates.length) lines.push(`plan 里写了、还没截的模板：${r.unknownTemplates.join("、")}`);
  const cov = formatCoverage(r);
  if (cov) lines.push(cov);
  lines.push(bad ? `${bad} 个模板有漏认或错认` : "模板都认得对");
  return lines.join("\n");
}

// ───────────── train 的用例检查：一帧交给脚本，看它做什么 ─────────────

export interface CaseCheck {
  ok: boolean;
  detail: string;
  move: ScriptMove;
}

const moveText = (m: ScriptMove): string =>
  m.kind === "act" ? `点了 ${actText(m.action)}` : m.kind === "ai" ? `交给 AI：${m.why}` : m.kind === "wait" ? "没动手（等待）" : "脚本已结束";

/** 看这一帧时有规则认出了它（不是只有「认不出」）：认不出的画面真跑时不动几秒就交给 AI，不能算"等着" */
const recognized = (m: ScriptMove) => m.kind === "wait" && m.rules.some((r) => r !== UNKNOWN_RULE);

/**
 * 把用例的一帧交给脚本，看它做什么，和期望比：
 * - tap：脚本要主动点，且点在期望区域里
 * - wait：脚本不能点，而且要有规则认出这一帧（认出了在等）
 * - avoid：脚本不能点在这个区域里（真跑时点了没反应）；点别处、或者认出画面后等着都行
 * 用例记了当时的脚本状态（c.state）就从那个状态开跑，靠 when 状态条件的规则才判得对。
 */
export async function checkCase(app: string, goal: string, c: Case, opts: { fresh?: boolean } = {}): Promise<CaseCheck> {
  const png = resolve(goalScriptDir(app, goal), c.image);
  const r = await dry(app, goal, [png], { plan: null, step: c.goalStep, fresh: opts.fresh, state: c.state });
  const step = r.steps.find((s) => s.step === c.goalStep) ?? r.steps[0];
  const f = step?.frames[0];
  if (!f) return { ok: false, detail: "没有跑出这一帧", move: { kind: "ended" } };
  const m = f.script;
  if (c.expect.kind === "wait") {
    if (m.kind === "wait" && !recognized(m))
      return { ok: false, detail: "没认出这一帧（规则都没对上）：真跑时画面不动几秒就会交给 AI；要有规则认出它再等", move: m };
    const ok = m.kind === "wait";
    return { ok, detail: ok ? "认出了、按预期等着" : `没等着：${moveText(m)}`, move: m };
  }
  if (c.expect.kind === "avoid") {
    const [x, y, w, h] = c.expect.box;
    if (m.kind === "wait")
      return recognized(m)
        ? { ok: true, detail: "认出了、没点（等着）", move: m }
        : { ok: false, detail: "没认出这一帧（规则都没对上）：真跑时画面不动几秒就会交给 AI", move: m };
    if (m.kind !== "act") return { ok: false, detail: moveText(m), move: m };
    const p = m.action as { x?: number; y?: number };
    const inside = isTap(m.action) && typeof p.x === "number" && typeof p.y === "number" && p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h;
    return inside
      ? { ok: false, detail: `还是点在没反应的地方（${p.x}, ${p.y}），要避开 [${x}, ${y}, ${w}, ${h}]`, move: m }
      : { ok: true, detail: `没点那块：${moveText(m)}`, move: m };
  }
  if (m.kind !== "act" || !isTap(m.action)) return { ok: false, detail: `没点：${moveText(m)}`, move: m };
  if (c.expect.loose) return { ok: true, detail: `动手了（等价选项，不限位置）：${moveText(m)}`, move: m };
  const [x, y, w, h] = c.expect.box;
  const p = m.action as { x: number; y: number };
  const ok = p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h;
  return {
    ok,
    detail: ok ? `点在期望区域（${p.x}, ${p.y}）` : `点歪了（${p.x}, ${p.y}），期望区域 [${x}, ${y}, ${w}, ${h}]`,
    move: m,
  };
}
