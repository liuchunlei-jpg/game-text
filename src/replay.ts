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
 * 画面规则：某个界面在每一局都反复出现（每局至少 RULE_MIN_PER_RUN 次）、每次都是点一下，比如肉鸽游戏战斗中反复弹出的
 * 「选一张技能卡」，每局点的位置还不一样，按顺序对不齐。这种界面不排进固定顺序，记成一条规则：看到它就点各局位置的中位数。
 * 规则的界面常是盖在动态画面上的弹窗（战斗背景每次不一样），整张图的指纹差得比固定步骤大，所以每条规则自己学一个阈值：
 * 取"规则帧之间最远的最近距离"和"其他帧到规则帧的最近距离"的中点；两者分不开就不建规则。
 *
 * 回放（main.ts）：每进入一个 step 换成它的那一段，记着走到第几步；规则在整段里一直有效（固定步骤走完了也有效）。画面对上当前步（或往后 2 步、或刚做过的上一步——重试）就执行；
 * 都对不上就等画面变过来，等太久才交给 AI；AI 做完后画面回到脚本里的某一步，就接着回放。
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
/** 一个界面每局至少点这么多次（并且每一局都有），才记成画面规则 */
const RULE_MIN_PER_RUN = 3;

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

/** 画面规则：看到这个界面就做这个动作，不按顺序、不限次数 */
export interface ReplayRule {
  screen: string;
  target: string;
  /** 各局点击位置的中位数 */
  action: Action;
  hashes: string[];
  /** 各局一共点了几次 */
  count: number;
  /** 画面和规则的指纹差不超过它才算对上（每条规则自己学的） */
  dist: number;
}

/** 目标里一个 step 的回放步骤 */
export interface ReplaySegment {
  /** step 的 id（没写 steps 的目标就是 goalId） */
  goalStep: string;
  /** 这一步成功了的局（目录名） */
  sources: string[];
  steps: ReplayStep[];
  rules: ReplayRule[];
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
/** 算同一个动作：类型相同、坐标相近；按键还要是同一个键 */
const sameAction = (a: Action, b: Action) =>
  a.type === b.type && nearPos(a, b) && (a.type !== "key" || (b.type === "key" && a.key === b.key));

interface RunFrame {
  screen: string;
  target: string;
  action: Action;
  hash: string;
}

/**
 * 一局里某个 step 中 AI 做的非等待动作，每帧一条。
 * 帧的 step 看 goalStep；早期的局没有这个字段，算作 firstStep。
 */
interface RunFrames {
  /** AI 做的非等待动作 */
  acts: RunFrame[];
  /** 这一步的所有帧（含等待、加载），算规则阈值用 */
  all: { screen: string; hash: string }[];
}

async function runFrames(dir: string, goalStep: string, firstStep: string): Promise<RunFrames> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const out: RunFrames = { acts: [], all: [] };
  for (const f of files) {
    const j = JSON.parse(await readFile(join(dir, f), "utf8"));
    if ((j.goalStep ?? firstStep) !== goalStep || !j.hash) continue;
    // 指纹从截图重新算（存档里的 hash 可能是旧算法算的）
    const hash = await dhashFile(join(dir, f.replace(".json", ".png"))).catch(() => j.hash as string);
    const screen: string = j.record?.screen ?? "";
    out.all.push({ screen, hash });
    if (j.auto || !j.action || j.verdict?.ok === false) continue;
    const a = j.action as Action;
    if (a.type === "wait") continue;
    out.acts.push({ screen, target: j.record?.target ?? "", action: a, hash });
  }
  return out;
}

/** 连续两步动作一样（同类型、坐标相近、同一个键，比如第一下没点中又点一次）合成一步 */
function mergeFrames(frames: RunFrame[]): RunStep[] {
  const out: RunStep[] = [];
  for (const fr of frames) {
    const last = out.at(-1);
    if (last && sameAction(last.action, fr.action)) {
      last.hashes.push(fr.hash);
      continue;
    }
    out.push({ screen: fr.screen, target: fr.target, action: fr.action, hashes: [fr.hash] });
  }
  return out;
}

/** 每一局都反复点（每局至少 RULE_MIN_PER_RUN 次）、动作都是 click 的界面 → 画面规则 */
function findRules(runs: RunFrames[]): ReplayRule[] {
  const names = new Set(runs.flatMap((r) => r.acts.map((f) => f.screen)).filter(Boolean));
  const rules: ReplayRule[] = [];
  for (const name of names) {
    const per = runs.map((r) => r.acts.filter((f) => f.screen === name));
    if (per.some((fs) => fs.length < RULE_MIN_PER_RUN)) continue;
    const acts = per.flat();
    if (acts.some((f) => f.action.type !== "click")) continue;
    // 阈值：规则帧彼此之间（留一）最远的最近距离，和其他界面的帧到规则帧的最近距离，取中点
    const hashes = acts.map((f) => f.hash);
    const inner = Math.max(...hashes.map((h, i) => minDist(h, hashes.filter((_, k) => k !== i))));
    const others = runs.flatMap((r) => r.all.filter((f) => f.screen !== name).map((f) => minDist(f.hash, hashes)));
    const outer = others.length ? Math.min(...others) : Infinity;
    if (inner >= outer) {
      console.log(`    「${name}」反复出现，但和其他界面的指纹分不开（内部 ${inner}，其他 ${outer}），不建规则`);
      continue;
    }
    const dist = Math.max(REPLAY_DIST, Number.isFinite(outer) ? Math.floor((inner + outer) / 2) : inner);
    const ps = acts.map((f) => pos(f.action)!);
    const action: Action = { type: "click", x: median(ps.map((p) => p[0])), y: median(ps.map((p) => p[1])) };
    rules.push({ screen: name, target: `${name}（画面规则：固定点中位数位置）`, action, hashes, count: acts.length, dist });
  }
  return rules;
}

interface Slot {
  items: RunStep[];
  runs: Set<number>;
}

const slotMatches = (s: Slot, r: RunStep) => {
  const a = s.items[0].action;
  return sameAction(a, r.action) && Math.min(...r.hashes.map((h) => minDist(h, s.items.flatMap((i) => i.hashes)))) <= ALIGN_DIST;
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
  const frames = await Promise.all(runDirs.map((d) => runFrames(d, goalStep, firstStep)));
  const rules = findRules(frames);
  const ruled = new Set(rules.map((r) => r.screen));
  let slots: Slot[] = [];
  for (const [k, fs] of frames.entries()) slots = align(slots, mergeFrames(fs.acts.filter((f) => !ruled.has(f.screen))), k);
  const need = Math.floor(runDirs.length / 2) + 1;
  const steps = slots
    .filter((s) => s.runs.size >= need)
    .map((s) => ({
      // 人类演示的帧没有界面名：优先用 AI 局里的名字和目标
      screen: (s.items.find((i) => i.screen) ?? s.items[0]).screen,
      target: (s.items.find((i) => i.screen) ?? s.items[0]).target,
      action: merge(s.items),
      hashes: s.items.flatMap((i) => i.hashes),
      support: s.runs.size,
    }));
  return { goalStep, sources: runDirs.map((d) => d.split("/").pop()!), steps, rules };
}

/** 生成一个目标的回放脚本：stepIds 是目标的所有 step（按顺序），每个 step 只用它成功了的局 */
export async function buildReplay(goal: string, stepIds: string[], runs: ReplayRun[]): Promise<ReplayScript> {
  const segments: ReplaySegment[] = [];
  for (const id of stepIds) {
    const dirs = runs.filter((r) => r.okSteps.has(id)).map((r) => r.dir);
    if (!dirs.length) continue;
    const seg = await buildSegment(id, stepIds[0], dirs);
    if (seg.steps.length || seg.rules.length) segments.push(seg);
  }
  return { goal, builtAt: new Date().toISOString(), segments };
}

export async function saveReplay(path: string, r: ReplayScript): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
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

export interface RulePick {
  rule: ReplayRule;
  dist: number;
}

/** 规则连续这么多次点了画面都没有明显变化，就停用这一段的规则（交给 AI） */
const RULE_MAX_NO_CHANGE = 3;

export class Replayer {
  /** 下一步该执行第几步 */
  pos = 0;
  /** 规则执行了几次 */
  ruleExecs = 0;
  /** 规则停用了（连续点了没反应） */
  rulesOff = false;
  private noChange = 0;
  private readonly execs: number[];

  constructor(readonly segment: ReplaySegment) {
    this.execs = segment.steps.map(() => 0);
  }

  /** 固定步骤都走完了 */
  get finished(): boolean {
    return this.pos >= this.segment.steps.length;
  }

  /** 还有能用的画面规则 */
  get hasRules(): boolean {
    return !this.rulesOff && (this.segment.rules?.length ?? 0) > 0;
  }

  /** 固定步骤走完、也没有规则：回放帮不上了 */
  get exhausted(): boolean {
    return this.finished && !this.hasRules;
  }

  /** 这一帧对上了哪条画面规则；对不上返回 null */
  pickRule(hash: string): RulePick | null {
    if (!this.hasRules) return null;
    let best: RulePick | null = null;
    for (const rule of this.segment.rules) {
      const dist = minDist(hash, rule.hashes);
      if (dist <= (rule.dist ?? REPLAY_DIST) && (!best || dist < best.dist)) best = { rule, dist };
    }
    return best;
  }

  /** 执行了一次规则；changed：画面有没有明显变化 */
  ruleDone(changed: boolean): void {
    this.ruleExecs += 1;
    this.noChange = changed ? 0 : this.noChange + 1;
    if (this.noChange >= RULE_MAX_NO_CHANGE) this.rulesOff = true;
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
    this.noChange = 0;
  }
}
