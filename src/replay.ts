/**
 * 回放脚本：把一个目标的成功局对齐成一串固定步骤，正式跑局时按顺序执行，不调用 AI。
 *
 * 为什么按顺序而不是按界面查表：指纹分不清只差引导手指的界面（「仲間レベルアップ」和「レベルアップ后」只差 6～15），
 * 同一个界面（剧情对话）不同时候该做的事也不同；按顺序走，第几步该做什么是确定的。
 *
 * 按目标的 step 切段（没写 steps 的目标只有一段，id 就是 goalId）：每段只用这一步成功了的局，
 * 失败局里成功的步骤也算，所以长流程不用整局成功也能学到前面的步骤。
 *
 * 生成（build-knowledge.ts，不调用 AI）：每局取出这一步里 AI 做的非等待动作（等待由回放时"等画面对上"代替），
 * 用最长公共子序列把各局对齐（动作类型相同、坐标相近、指纹相近才算同一步），保留过半数局都有的步骤。
 * 存在 knowledge/<appId>/<goalId>/replay.json。
 *
 * 回放（main.ts）：每进入一个 step 换成它的那一段，记着走到第几步。画面对上当前步（或往后 2 步、或刚做过的上一步——重试）就执行；
 * 都对不上就等画面变过来，等太久才交给 AI；AI 做完后画面回到脚本里的某一步，就接着回放。
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Action } from "./browser.js";
import { dhashFile, hamming } from "./hash.js";

/** 对齐时两步的指纹差不超过它才算同一步（实测同一步跨局 2～27，相邻不同步 34 以上） */
const ALIGN_DIST = 40;
/** 回放时画面和某一步的指纹差不超过它才算对上（每步存了各局的指纹，取最近的） */
export const REPLAY_DIST = 22;
/** 坐标（视口 CSS 像素）相差不超过它算同一个位置 */
const SAME_POS = 24;
/** 往后最多看几步（画面跳过了某一步，比如漫画播完直接到了引导） */
const LOOKAHEAD = 2;
/** 不是当前步（跳步或重试）的额外距离，同样像时优先当前步 */
const OFF_PENALTY = 3;
/** 每一步最多执行几次：连点可能要多来几轮（战斗），单击、长按最多重试一次 */
const MAX_EXEC: Record<string, number> = { repeat: 3 };
const MAX_EXEC_DEFAULT = 2;

export interface ReplayStep {
  /** 规范界面名和点击目标，只用于日志和给 AI 的"最近几步" */
  screen: string;
  target: string;
  /** 视口坐标的动作（各局的中位数） */
  action: Action;
  /** 执行前的画面指纹（来自各局） */
  hashes: string[];
  /** 几局有这一步 */
  support: number;
}

/** 目标里一个 step 的回放步骤 */
export interface ReplaySegment {
  /** step 的 id（没写 steps 的目标就是 goalId） */
  goalStep: string;
  /** 这一步成功了的局（目录名） */
  sources: string[];
  steps: ReplayStep[];
}

export interface ReplayScript {
  goal: string;
  builtAt: string;
  /** 只有生成出步骤的 step 才有一段（act: false 的步骤、没有成功局的步骤没有） */
  segments: ReplaySegment[];
}

/** 一局用来生成回放的信息 */
export interface ReplayRun {
  dir: string;
  /** 这一局里成功了的 step id */
  okSteps: Set<string>;
}

// ───────────────────────────── 生成 ─────────────────────────────

interface RunStep {
  screen: string;
  target: string;
  action: Action;
  hashes: string[];
}

const pos = (a: Action): [number, number] | null => ("x" in a && "y" in a ? [a.x, a.y] : null);
const minDist = (h: string, hs: string[]) => Math.min(...hs.map((x) => hamming(h, x)));
const nearPos = (a: Action, b: Action) => {
  const [p, q] = [pos(a), pos(b)];
  return !p || !q || (Math.abs(p[0] - q[0]) <= SAME_POS && Math.abs(p[1] - q[1]) <= SAME_POS);
};

/**
 * 一局里某个 step 中 AI 做的非等待动作；连续两步动作一样（同类型、坐标相近，比如第一下没点中又点一次）合成一步。
 * 帧的 step 看 goalStep；早期的局没有这个字段，算作 firstStep。
 */
async function runSteps(dir: string, goalStep: string, firstStep: string): Promise<RunStep[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const out: RunStep[] = [];
  for (const f of files) {
    const j = JSON.parse(await readFile(join(dir, f), "utf8"));
    if ((j.goalStep ?? firstStep) !== goalStep) continue;
    if (j.auto || !j.hash || !j.action || j.verdict?.ok === false) continue;
    const a = j.action as Action;
    if (a.type === "wait") continue;
    // 指纹从截图重新算（存档里的 hash 可能是旧算法算的）
    j.hash = await dhashFile(join(dir, f.replace(".json", ".png"))).catch(() => j.hash);
    const last = out.at(-1);
    if (last && last.action.type === a.type && nearPos(last.action, a)) {
      last.hashes.push(j.hash);
      continue;
    }
    out.push({ screen: j.record?.screen ?? "", target: j.record?.target ?? "", action: a, hashes: [j.hash] });
  }
  return out;
}

interface Slot {
  items: RunStep[];
  runs: Set<number>;
}

const slotMatches = (s: Slot, r: RunStep) => {
  const a = s.items[0].action;
  return a.type === r.action.type && nearPos(a, r.action) && Math.min(...r.hashes.map((h) => minDist(h, s.items.flatMap((i) => i.hashes)))) <= ALIGN_DIST;
};

/** 最长公共子序列：把一局的步骤并进已有的槽；对不上的步骤插成新槽 */
function align(slots: Slot[], seq: RunStep[], run: number): Slot[] {
  const [m, n] = [slots.length, seq.length];
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1], slotMatches(slots[i - 1], seq[j - 1]) ? dp[i - 1][j - 1] + 1 : -1);
    }
  }
  const out: Slot[] = [];
  let [i, j] = [m, n];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && slotMatches(slots[i - 1], seq[j - 1]) && dp[i][j] === dp[i - 1][j - 1] + 1) {
      slots[i - 1].items.push(seq[j - 1]);
      slots[i - 1].runs.add(run);
      out.push(slots[i - 1]);
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      out.push({ items: [seq[j - 1]], runs: new Set([run]) });
      j--;
    } else {
      out.push(slots[i - 1]);
      i--;
    }
  }
  return out.reverse();
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};

function merge(items: RunStep[]): Action {
  const a = items[0].action;
  const xs = items.map((i) => pos(i.action)).filter((p) => p !== null);
  if (!xs.length) return a;
  const [x, y] = [median(xs.map((p) => p[0])), median(xs.map((p) => p[1]))];
  switch (a.type) {
    case "press":
      return { ...a, x, y, ms: median(items.map((i) => (i.action as { ms: number }).ms)) };
    case "click":
    case "repeat":
      return { ...a, x, y };
    default:
      return a; // drag 不取中位数，用第一局的
  }
}

/** 用一个 step 成功了的局生成这一段 */
async function buildSegment(goalStep: string, firstStep: string, runDirs: string[]): Promise<ReplaySegment> {
  let slots: Slot[] = [];
  for (const [k, dir] of runDirs.entries()) slots = align(slots, await runSteps(dir, goalStep, firstStep), k);
  const need = Math.floor(runDirs.length / 2) + 1;
  const steps = slots
    .filter((s) => s.runs.size >= need)
    .map((s) => ({
      screen: s.items[0].screen,
      target: s.items[0].target,
      action: merge(s.items),
      hashes: s.items.flatMap((i) => i.hashes),
      support: s.runs.size,
    }));
  return { goalStep, sources: runDirs.map((d) => d.split("/").pop()!), steps };
}

/** 生成一个目标的回放脚本：stepIds 是目标的所有 step（按顺序），每个 step 只用它成功了的局 */
export async function buildReplay(goal: string, stepIds: string[], runs: ReplayRun[]): Promise<ReplayScript> {
  const segments: ReplaySegment[] = [];
  for (const id of stepIds) {
    const dirs = runs.filter((r) => r.okSteps.has(id)).map((r) => r.dir);
    if (!dirs.length) continue;
    const seg = await buildSegment(id, stepIds[0], dirs);
    if (seg.steps.length) segments.push(seg);
  }
  return { goal, builtAt: new Date().toISOString(), segments };
}

export async function saveReplay(path: string, r: ReplayScript): Promise<void> {
  await writeFile(path, JSON.stringify(r, null, 1) + "\n");
}

export async function loadReplay(path: string): Promise<ReplayScript | null> {
  try {
    const r = JSON.parse(await readFile(path, "utf8")) as ReplayScript;
    return r.segments?.length ? r : null; // 旧格式（没有 segments）不用，重新生成即可
  } catch {
    return null;
  }
}

// ───────────────────────────── 回放 ─────────────────────────────

export interface ReplayPick {
  index: number;
  step: ReplayStep;
  dist: number;
  /** 相对当前步：0 当前步，>0 跳过了几步，-1 重试上一步 */
  offset: number;
}

export class Replayer {
  /** 下一步该执行第几步 */
  pos = 0;
  private readonly execs: number[];

  constructor(readonly segment: ReplaySegment) {
    this.execs = segment.steps.map(() => 0);
  }

  get finished(): boolean {
    return this.pos >= this.segment.steps.length;
  }

  /** 这一帧对上了哪一步；都对不上返回 null */
  pick(hash: string): ReplayPick | null {
    let best: (ReplayPick & { score: number }) | null = null;
    const steps = this.segment.steps;
    for (let i = Math.max(0, this.pos - 1); i <= Math.min(steps.length - 1, this.pos + LOOKAHEAD); i++) {
      const step = steps[i];
      if (this.execs[i] >= (MAX_EXEC[step.action.type] ?? MAX_EXEC_DEFAULT)) continue;
      const dist = minDist(hash, step.hashes);
      if (dist > REPLAY_DIST) continue;
      const offset = i - this.pos;
      const score = dist + (offset === 0 ? 0 : OFF_PENALTY);
      if (!best || score < best.score) best = { index: i, step, dist, offset, score };
    }
    return best && { index: best.index, step: best.step, dist: best.dist, offset: best.offset };
  }

  /** 执行了第 i 步 */
  done(i: number): void {
    this.execs[i] += 1;
    this.pos = i + 1;
  }
}
