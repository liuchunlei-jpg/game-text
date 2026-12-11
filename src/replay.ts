/**
 * 回放脚本：把一个目标的成功局对齐成一串固定步骤，正式跑局时按顺序执行，不调用 AI。
 *
 * 为什么按顺序而不是按界面查表：指纹分不清只差引导手指的界面（「仲間レベルアップ」和「レベルアップ后」只差 6～15），
 * 同一个界面（剧情对话）不同时候该做的事也不同；按顺序走，第几步该做什么是确定的。
 *
 * 按目标的 step 切段（没写 steps 的目标只有一段，id 就是 goalId）：每段只用这一步成功了的局，
 * 失败局里成功的步骤也算，所以长流程不用整局成功也能学到前面的步骤。
 *
 * 生成（build-knowledge.ts，不调用 AI）：每局取出这一步里做的非等待动作（等待由回放时"等画面对上"代替），
 * 用最长公共子序列把各局对齐（动作类型相同、坐标相近、指纹相近才算同一步），保留过半数局都有的步骤。
 * 存在 knowledge/<appId>/<goalId>/replay.json。
 *
 * 训练就是这样把调用 AI 的帧学成回放：练习局开着回放跑，回放做的步和 AI 补的步合起来是这一局完整的动作序列，一起对齐。
 * 回放接不住、AI 补上的动作，过半数局都有就成了脚本里新的一步（插在它前后的回放步之间）；位置、次数随机的学成画面规则。
 * 回放做了、但多数局里没再出现的步骤（游戏变了、走了别的路）会掉出脚本。
 *
 * 画面规则：游戏里次数、顺序、时机随机的地方（掷几次骰子才触发事件、战斗中反复弹出的「选一张技能卡」、随机插进来的弹窗），
 * 按顺序对不齐。满足下面任一条的界面不排进固定顺序，记成一条规则：看到它就做这个动作（位置取中位数），不按顺序、不限次数：
 *   - 动作一致：至少 RULE_MIN_RUNS 局出现过，各局在这里做的动作基本一样（同一个动作占 RULE_SHARE 以上）；和多数不一样的少数动作仍然排进固定顺序
 *   - 反复点：每一局都在这里点了至少 RULE_MIN_PER_RUN 次、都是单击，而且是在少数几个位置上来回点（点哪个都行，比如每局位置不同的
 *     「选一张技能卡」，点中位数位置）。每个位置只点一次的（依次翻开几个盒子）是固定顺序，不算
 * 段内规则（findLocalRules）：骨架里同一个动作在一段里出现好几次、各局次数又不一样（掷骰子反复按 GO），按顺序对不齐——
 * 指针过了那一步就不能再做，多出来的每一次都得问 AI。这一段里的这个动作就从固定顺序里拿掉，记成只在这一段里有效的规则。
 * 阈值只和这一段里做别的事的帧比，所以全局分不开的画面（棋盘：前面点 GO、最后点「建築」）在段内也能建规则。
 * 界面名先换成知识库里的规范名（canon）：每局的 AI 起名不一样，不换就凑不到一起。人类演示补过标注（learn-demo.ts）才有界面名，没补的不参与规则。
 * 规则还会参考只学规则的局（ReplayRun.ruleSteps：这一步走过回放的局、正式运行的局）里 AI 做的步：
 * 回放接不住、每次都得问 AI 的画面（位置不固定的弹窗、对话框），AI 每局都这么做，就学成规则，下次不用再问。
 * 规则的界面常是盖在动态画面上的弹窗（战斗背景每次不一样），整张图的指纹差得比固定步骤大，所以每条规则自己学一个阈值：
 * 取"规则帧之间最远的最近距离"和"该做别的事的帧到规则帧的最近距离"的中点；两者分不开就不建规则。
 *
 * 回放（main.ts）：每进入一个 step 换成它的那一段，记着走到第几步；全局规则在整段里一直有效（固定步骤走完了也有效），段内规则只在它那一段里有效；
 * 固定步骤优先，然后段内规则，然后全局规则。画面对上当前步（或往后 2 步、或刚做过的上一步——重试）就执行；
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
/** 一个界面每局至少点这么多次（并且每一局都有），位置不一样也记成画面规则（点中位数位置），比如每局位置不同的「选一张技能卡」 */
const RULE_MIN_PER_RUN = 3;
/** 一个界面至少在这么多局里出现过，动作又基本一致，也记成画面规则 */
const RULE_MIN_RUNS = 2;
/** 各局在这个界面上的动作，同一个动作至少占这么多，才记成画面规则 */
const RULE_SHARE = 0.8;
/** 规则的阈值至少要比"该做别的事的画面"近这么多（各局之间同一画面的正常波动），留不出余量就不建规则 */
const RULE_MARGIN = 8;
/**
 * 段内规则的余量：只和这一段里实际出现过的、做别的事的画面比（全局规则要防整局里没见过的画面，留得多），
 * 做错了也只是多点一下（连续几次没反应规则就停用）
 */
const RULE_MARGIN_LOCAL = 4;
/** 段内规则一局最多执行各局最多次数的这么多倍 */
const LOCAL_MAX_FACTOR = 1.5;
/** 规则帧彼此远近取的分位数 */
const RULE_INNER_Q = 0.9;
/** 回放做的步画面变化至少这么多，才拿来当"别的界面"算规则阈值（和 main.ts 的 NO_CHANGE 一样） */
const RULE_REPLAY_CHANGED = 0.03;
/**
 * 每一步、每条规则最多存几个指纹：来源局多了（加上重试的帧）会越积越多，"最近的一个"越来越容易碰巧对上。
 * 超过时挑彼此差得最远的留下（见 thin）
 */
const MAX_STEP_HASHES = 16;
const MAX_RULE_HASHES = 32;
/** 能记成画面规则的动作类型 */
const RULE_TYPES = new Set(["click", "repeat", "press"]);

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
  /** 各局位置的中位数 */
  action: Action;
  hashes: string[];
  /** 各局一共做了几次 */
  count: number;
  /** 画面和规则的指纹差不超过它才算对上（每条规则自己学的） */
  dist: number;
  /**
   * 段内规则才有：只在回放走到固定步骤 from～to 之间（做完第 from 步、还没做第 to+1 步，步骤从 1 数；也就是 pos 在 [from, to]）时有效，
   * 和全局规则都对上时它优先；一局最多执行 max 次（防止指针停在段里、游戏已经走到后面，还在一直做）。没有这个字段的是全局规则
   */
  window?: { from: number; to: number; max: number };
}

/** 目标里一个 step 的回放步骤 */
export interface ReplaySegment {
  /** step 的 id（没写 steps 的目标就是 goalId） */
  goalStep: string;
  /** 这一步成功了的局（目录名），固定步骤由它们对齐 */
  sources: string[];
  /** 只用来学画面规则的局（目录名）：这一步走过回放的局、正式运行的局，只学其中 AI 做的步 */
  ruleSources?: string[];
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
  /** 这一局里成功了的 step id：固定步骤和画面规则都从这些步学 */
  okSteps: Set<string>;
  /**
   * 这一局里成功了、但只拿来学画面规则的 step id（正式运行的局、不是最近一次训练的局）：
   * 其中 AI 做的步学成规则（比如每局都会碰到、位置却不固定的弹窗），回放做的步不学；不排进固定顺序
   */
  ruleSteps?: Set<string>;
}

// ───────────────────────────── 生成 ─────────────────────────────

interface RunStep {
  screen: string;
  target: string;
  action: Action;
  hashes: string[];
  /** 第几局（buildSegment 里 frames 的下标） */
  run: number;
  /** 第一帧的帧号（NNNN.json 的 NNNN） */
  n: number;
}

const pos = (a: Action): [number, number] | null => ("x" in a && "y" in a ? [a.x, a.y] : null);
const minDist = (h: string, hs: string[]) => Math.min(...hs.map((x) => hamming(h, x)));
const near = (a: Action, b: Action, d: number) => {
  const [p, q] = [pos(a), pos(b)];
  return !p || !q || (Math.abs(p[0] - q[0]) <= d && Math.abs(p[1] - q[1]) <= d);
};
const nearPos = (a: Action, b: Action) => near(a, b, SAME_POS);
/** 算同一个动作：类型相同、坐标相近；按键还要是同一个键 */
const sameAction = (a: Action, b: Action) =>
  a.type === b.type && nearPos(a, b) && (a.type !== "key" || (b.type === "key" && a.key === b.key));

interface RunFrame {
  screen: string;
  target: string;
  action: Action;
  hash: string;
  /** 帧号 */
  n: number;
}

/**
 * 一局里某个 step 中做的非等待动作，每帧一条。
 * 帧的 step 看 goalStep；早期的局没有这个字段，算作 firstStep。
 */
interface RunFrames {
  /** 做的非等待动作：AI（或人）做的；withReplay 时还有回放做的（固定步骤、画面规则、引导标识） */
  acts: RunFrame[];
  /** 这一步的所有帧（含加载、回放做的步；没做动作的 action 为 null），算规则阈值用 */
  all: { screen: string; hash: string; action: Action | null; n: number }[];
}

/** 原始局的界面名 → 知识库里的规范名 */
export type Canon = (name: string) => string;

/** withReplay：回放做的动作也算（用来对齐固定步骤的局）；只学规则的局只算 AI 做的 */
async function runFrames(dir: string, goalStep: string, firstStep: string, canon: Canon, withReplay: boolean): Promise<RunFrames> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const out: RunFrames = { acts: [], all: [] };
  for (const f of files) {
    const j = JSON.parse(await readFile(join(dir, f), "utf8"));
    if ((j.goalStep ?? firstStep) !== goalStep || !j.hash) continue;
    // 指纹从截图重新算（存档里的 hash 可能是旧算法算的）
    const hash = await dhashFile(join(dir, f.replace(".json", ".png"))).catch(() => j.hash as string);
    const raw: string = j.record?.screen ?? "";
    const screen = raw ? canon(raw) : "";
    const did = j.action && j.verdict?.ok !== false && j.action.type !== "wait" ? (j.action as Action) : null;
    // 动作序列：AI（或人）做的；对齐固定步骤的局还算回放做的（画面变化小的也算，比如对话框换一句）
    const a = !j.auto || (withReplay && j.auto === "replay") ? did : null;
    const n = Number(f.slice(0, 4));
    if (a) out.acts.push({ screen, target: j.record?.target ?? "", action: a, hash, n });
    // 算规则阈值的帧：回放的只算做了动作、画面也变了的。在等画面对上（没做动作）的帧界面名是猜的，常常就是下一步 AI 要处理的画面；
    // 做了没反应的多半是认错了画面。这两种算成"别的界面"都会把规则阈值压得太紧
    if (j.auto === "replay" && (!did || !(j.diff >= RULE_REPLAY_CHANGED))) continue;
    out.all.push({ screen, hash, action: j.auto === "loading" ? null : did, n });
  }
  return out;
}

/** 连续两步动作一样（同类型、坐标相近、同一个键，比如第一下没点中又点一次）合成一步 */
function mergeFrames(frames: RunFrame[], run: number): RunStep[] {
  const out: RunStep[] = [];
  for (const fr of frames) {
    const last = out.at(-1);
    if (last && sameAction(last.action, fr.action)) {
      last.hashes.push(fr.hash);
      continue;
    }
    out.push({ screen: fr.screen, target: fr.target, action: fr.action, hashes: [fr.hash], run, n: fr.n });
  }
  return out;
}

/** 把动作按"同一个动作"分组，大的组在前 */
function cluster<T extends { action: Action }>(items: T[]): T[][] {
  const groups: T[][] = [];
  for (const it of items) {
    const g = groups.find((x) => sameAction(x[0].action, it.action));
    if (g) g.push(it);
    else groups.push([it]);
  }
  return groups.sort((a, b) => b.length - a.length);
}

/**
 * 画面规则：反复点的界面，或者动作一致的界面（见文件开头）。
 * 只用有界面名的局（AI 跑的局）；人类演示的帧没有界面名，认不出是哪个界面。
 */
function findRules(all: RunFrames[]): ReplayRule[] {
  const runs = all.filter((r) => r.acts.some((f) => f.screen));
  const names = new Set(runs.flatMap((r) => r.acts.map((f) => f.screen)).filter(Boolean));
  const rules: ReplayRule[] = [];
  for (const name of names) {
    const per = runs.map((r) => r.acts.filter((f) => f.screen === name));
    const acts = per.flat();
    const main = cluster(acts)[0];
    // 动作一致：优先；少数不一样的动作仍然排进固定顺序
    const consistent =
      per.filter((fs) => fs.length).length >= RULE_MIN_RUNS && main.length / acts.length >= RULE_SHARE && RULE_TYPES.has(main[0].action.type);
    // 反复点：每局都在少数几个位置上来回点（点击次数至少是位置数的两倍），点哪个都行，比如「选一张技能卡」。
    // 每个位置只点一次的（比如依次翻开几个盒子）是固定顺序，不算
    const seen = per.filter((fs) => fs.length);
    const repeated =
      acts.every((f) => f.action.type === "click") &&
      seen.length >= RULE_MIN_RUNS &&
      seen.every((fs) => fs.length >= RULE_MIN_PER_RUN && cluster(fs).length * 2 <= fs.length);
    if (!consistent && !repeated) continue;
    const top = consistent ? main : acts;
    const rep = mergeActions(top.map((f) => f.action));
    // 别的界面上做的也是这个动作（比如「棋盘-GO引导」也是点 GO），规则在那里生效也没错，不算"别的"
    const others = runs.flatMap((r) => r.all.filter((f) => f.screen !== name && !(f.action && sameAction(f.action, rep))).map((f) => f.hash));
    const t = ruleThreshold(
      `「${name}」的动作一致`,
      top.map((f) => f.hash),
      others,
    );
    if (t) rules.push({ screen: name, target: `${name}（画面规则）`, action: rep, hashes: t.hashes, count: top.length, dist: t.dist });
  }
  return rules;
}

/**
 * 规则的指纹阈值：规则帧彼此之间（留一）最远的最近距离，和"该做别的事"的帧（others）到规则帧的最近距离，取中点。
 * 分不开（others 和规则帧一样近）返回 null，并打印原因（what 开头）。
 */
function ruleThreshold(what: string, all: string[], others: string[], margin = RULE_MARGIN): { hashes: string[]; dist: number } | null {
  const od = others.map((h) => minDist(h, all));
  const outer = od.length ? Math.min(...od) : Infinity;
  // 离群的规则帧（和其他规则帧都不像，比如棋盘上正好盖着别的东西）不拿来认这个界面，剩下的至少要占一半
  const nn = all.map((h, i) => minDist(h, all.filter((_, k) => k !== i)));
  const hashes = all.filter((_, i) => nn[i] < outer);
  if (hashes.length < Math.max(2, Math.ceil(all.length / 2))) {
    console.log(`    ${what}，但和其他界面的指纹分不开（其他界面最近 ${outer}，${all.length} 帧里只有 ${hashes.length} 帧比它近），不建规则`);
    return null;
  }
  // 规则帧彼此的远近取 90 分位（不到 10 帧时就是最远的）：帧多了总有几帧离得远一点，不能因为它们就整条不建
  const near = nn.filter((d) => d < outer).sort((a, b) => a - b);
  const inner = near[Math.ceil(near.length * RULE_INNER_Q) - 1];
  // 阈值取中点，至少 REPLAY_DIST；但要比"该做别的事的帧"近出 RULE_MARGIN（否则换一局就可能在那些画面上做错，
  // 比如只差一个引导手指的两个界面）。样本少（不到 RULE_MIN_PER_RUN 帧）时中点不可靠，不比对齐固定步骤时还松
  const mid = Number.isFinite(outer) ? Math.floor((inner + outer) / 2) : inner;
  const cap = hashes.length < RULE_MIN_PER_RUN ? ALIGN_DIST : Infinity;
  const dist = Math.min(cap, outer - margin, Math.max(REPLAY_DIST, mid));
  if (dist < inner) {
    console.log(`    ${what}，但和其他界面的指纹分不开（内部 ${inner}，其他界面最近 ${outer}），不建规则`);
    return null;
  }
  return { hashes, dist };
}

/** 这一帧的动作是不是某条规则会做的（同一个动作，画面也对得上）：这种帧不排进固定顺序 */
const ruledBy = (rules: ReplayRule[], f: RunFrame) => rules.some((r) => sameAction(r.action, f.action) && minDist(f.hash, r.hashes) <= r.dist);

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

/** 同一个动作的几次取中位数（位置、长按时长） */
function mergeActions(actions: Action[]): Action {
  const a = actions[0];
  const xs = actions.map((i) => pos(i)).filter((p) => p !== null);
  if (!xs.length) return a;
  const [x, y] = [median(xs.map((p) => p[0])), median(xs.map((p) => p[1]))];
  switch (a.type) {
    case "press":
      return { ...a, x, y, ms: median(actions.map((i) => (i as { ms: number }).ms)) };
    case "click":
    case "repeat":
      return { ...a, x, y };
    default:
      return a; // drag 不取中位数，用第一局的
  }
}

/** 段内规则（还没换算成固定步骤的编号）：slots 里 lo～hi 这一段 */
interface LocalRule {
  rule: ReplayRule;
  lo: number;
  hi: number;
  /** 从固定顺序里拿掉的槽（这一段里做这个动作的） */
  drop: Set<number>;
}

/**
 * 段内规则：骨架里同一个动作在一段里出现了好几次（掷骰子按 GO），各局在这段里做的次数又不一样（或者有多出来、没进骨架的），
 * 按顺序就对不齐：指针过了那一步就不能再做，多出来的每一次都得问 AI。把这一段里的这个动作记成只在这段里有效的规则：
 * 从骨架的第一次到最后一次之间，看到规则画面就做。
 * 阈值只和这一段里做别的事的帧比：段外同样的画面要做别的（最后在棋盘上点「建築」），不算，所以全局分不开的画面在段内也能建规则。
 */
function findLocalRules(slots: Slot[], kept: boolean[], frames: RunFrames[]): LocalRule[] {
  const act = (i: number) => mergeActions(slots[i].items.map((x) => x.action));
  // 骨架里的步骤按动作分组：同一个位置的单击、长按，画面也像（和对齐时一样的标准）。
  // 光看位置不够：建造面板里的卡片正好和棋盘上的 GO 在同一个位置
  const hs = (i: number) => slots[i].items.flatMap((x) => x.hashes);
  const like = (i: number, j: number) => sameAction(act(i), act(j)) && Math.min(...hs(i).map((h) => minDist(h, hs(j)))) <= ALIGN_DIST;
  const groups: number[][] = [];
  for (const [i, k] of kept.entries()) {
    if (!k || !RULE_TYPES.has(act(i).type)) continue;
    const g = groups.find((g) => g.some((j) => like(i, j)));
    if (g) g.push(i);
    else groups.push([i]);
  }
  const out: LocalRule[] = [];
  for (const g of groups.filter((g) => g.length >= 2)) {
    const [lo, hi] = [g[0], g.at(-1)!];
    const acts = g.map(act);
    const isA = (a: Action) => acts.some((b) => sameAction(a, b));
    // 这一段里的这个动作：位置一样，画面也要像骨架里的那几步（同一个位置的建造卡片对齐时可能落进这一段，不算）
    const ghs = g.flatMap(hs);
    const mine = (it: RunStep) => isA(it.action) && Math.min(...it.hashes.map((h) => minDist(h, ghs))) <= ALIGN_DIST;
    const inWin: RunStep[] = [];
    let extra = false;
    for (let i = lo; i <= hi; i++) {
      for (const it of slots[i].items) {
        if (!mine(it)) continue;
        inWin.push(it);
        if (!kept[i]) extra = true;
      }
    }
    // 各局在这段里做了几次（连着做的算几次）
    const runs = [...new Set(inWin.map((x) => x.run))];
    const counts = runs.map((k) => inWin.filter((x) => x.run === k).reduce((n, x) => n + x.hashes.length, 0));
    const name = majority(inWin.map((x) => x.screen).filter(Boolean)) ?? "（画面）";
    const what = `「${name}」上的 ${acts[0].type}（第 ${lo + 1}～${hi + 1} 槽，${g.length} 次进了骨架，各局 ${counts.join("/")} 次）`;
    if (!extra && new Set(counts).size <= 1) continue; // 每局次数一样，按顺序就能走，不用规则
    // 这一段里做别的事的帧：每局从这段里自己的第一步，到这段后面的第一步之前。
    // 只算真做了别的动作、而且离得远的：点同一个大按钮的另一处（GO 的上半部）不算别的事；
    // 没做动作的帧（等演出播完、加载）也不算，这一段里本来就在反复操作，演出中多点一下最多被忽略，连续几次没反应规则会停用
    // 同一个位置的单击、连点、长按算同一件事（AI 有时用连点按 GO）
    const other = (a: Action | null) => !!a && !(RULE_TYPES.has(a.type) && acts.some((b) => near(a, b, 2 * SAME_POS)));
    const others: string[] = [];
    for (const [k, fs] of frames.entries()) {
      const mine = slots.flatMap((s, i) => s.items.filter((x) => x.run === k).map((x) => ({ i, n: x.n })));
      const start = Math.min(...mine.filter((x) => x.i >= lo && x.i <= hi).map((x) => x.n));
      const end = Math.min(...mine.filter((x) => x.i > hi).map((x) => x.n));
      if (!Number.isFinite(start)) continue;
      for (const f of fs.all) if (f.n >= start && f.n < end && other(f.action)) others.push(f.hash);
    }
    const t = ruleThreshold(`段内规则 ${what}`, inWin.flatMap((x) => x.hashes), others, RULE_MARGIN_LOCAL);
    if (!t) continue;
    const drop = new Set<number>();
    for (let i = lo; i <= hi; i++) if (slots[i].items.some(mine)) drop.add(i);
    const rep = mergeActions(inWin.map((x) => x.action));
    const target = (inWin.find((x) => x.screen) ?? inWin[0]).target;
    out.push({
      rule: { screen: name, target, action: rep, hashes: t.hashes, count: counts.reduce((a, b) => a + b, 0), dist: t.dist, window: { from: 0, to: 0, max: Math.ceil(LOCAL_MAX_FACTOR * Math.max(...counts)) } },
      lo,
      hi,
      drop,
    });
    console.log(`    建段内规则 ${what}，指纹差阈值 ${t.dist}`);
  }
  return out;
}

/**
 * 去掉重复的指纹，超过 max 个时挑一组彼此差得最远的留下（最远点采样）：先取离其他都最近的那个（最典型的），
 * 再一个个加"离已选的最远"的，直到 max 个。这样各局、各种样子都还在，去掉的每个都和留下的某个很像，认画面的范围基本不变
 */
export function thin(hashes: string[], max: number): string[] {
  const hs = [...new Set(hashes)];
  if (hs.length <= max) return hs;
  const sum = hs.map((h) => hs.reduce((n, x) => n + hamming(h, x), 0));
  const picked = [hs[sum.indexOf(Math.min(...sum))]];
  const near = hs.map((h) => hamming(h, picked[0]));
  while (picked.length < max) {
    const i = near.indexOf(Math.max(...near));
    picked.push(hs[i]);
    hs.forEach((h, k) => (near[k] = Math.min(near[k], hamming(h, hs[i]))));
  }
  return picked;
}

/** 段内规则的范围，给人看：pos 在 [from, to] 就是做完第 from 步之后、第 to+1 步之前（步骤从 1 数） */
export function windowText(w: { from: number; to: number }): string {
  return `${w.from ? `第 ${w.from} 步之后` : "开头"}～第 ${w.to + 1} 步之前`;
}

/** 出现最多的值 */
function majority(xs: string[]): string | null {
  const c = new Map<string, number>();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** 用一个 step 成功了的局生成这一段 */
async function buildSegment(goalStep: string, firstStep: string, runDirs: string[], ruleDirs: string[], canon: Canon): Promise<ReplaySegment> {
  const frames = await Promise.all(runDirs.map((d) => runFrames(d, goalStep, firstStep, canon, true)));
  const extra = await Promise.all(ruleDirs.map((d) => runFrames(d, goalStep, firstStep, canon, false)));
  const rules = findRules([...frames, ...extra]);
  // 规则会做的动作不排进固定顺序；规则界面上和多数不一样的少数动作仍然排进去。人类演示的帧也按动作和画面判断
  let slots: Slot[] = [];
  for (const [k, fs] of frames.entries()) slots = align(slots, mergeFrames(fs.acts.filter((f) => !ruledBy(rules, f)), k), k);
  const need = Math.floor(runDirs.length / 2) + 1;
  const kept = slots.map((s) => s.runs.size >= need);
  // 段内规则做的步从固定顺序里拿掉；它的有效范围换算成剩下的固定步骤的编号
  const locals = findLocalRules(slots, kept, frames);
  const final = slots.map((_, i) => i).filter((i) => kept[i] && !locals.some((l) => l.drop.has(i)));
  for (const l of locals) {
    l.rule.window!.from = final.filter((i) => i < l.lo).length;
    l.rule.window!.to = final.filter((i) => i <= l.hi).length;
    rules.push(l.rule);
  }
  const steps = final
    .map((i) => slots[i])
    .map((s) => ({
      // 人类演示的帧没有界面名：优先用 AI 局里的名字和目标
      screen: (s.items.find((i) => i.screen) ?? s.items[0]).screen,
      target: (s.items.find((i) => i.screen) ?? s.items[0]).target,
      action: mergeActions(s.items.map((i) => i.action)),
      hashes: thin(s.items.flatMap((i) => i.hashes), MAX_STEP_HASHES),
      support: s.runs.size,
    }));
  const name = (d: string) => d.split("/").pop()!;
  // 规则的指纹在上面还要用全的（判断哪些帧归规则管、不排进固定顺序），写出去时才精简
  const out = rules.map((r) => ({ ...r, hashes: thin(r.hashes, MAX_RULE_HASHES) }));
  return { goalStep, sources: runDirs.map(name), ...(ruleDirs.length ? { ruleSources: ruleDirs.map(name) } : {}), steps, rules: out };
}

/** 生成一个目标的回放脚本：stepIds 是目标的所有 step（按顺序），每个 step 只用它成功了的局 */
export async function buildReplay(goal: string, stepIds: string[], runs: ReplayRun[], canon: Canon = (n) => n): Promise<ReplayScript> {
  const segments: ReplaySegment[] = [];
  for (const id of stepIds) {
    const dirs = runs.filter((r) => r.okSteps.has(id)).map((r) => r.dir);
    // 没有能对齐固定步骤的局就不生成这一段（调用方沿用旧脚本里的），只学规则的局不够
    if (!dirs.length) continue;
    const ruleDirs = runs.filter((r) => !r.okSteps.has(id) && r.ruleSteps?.has(id)).map((r) => r.dir);
    const seg = await buildSegment(id, stepIds[0], dirs, ruleDirs, canon);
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

/** 一条规则连续这么多次做了画面都没有明显变化，就停用这一条（交给 AI）；别的规则照常 */
const RULE_MAX_NO_CHANGE = 3;

export class Replayer {
  /** 下一步该执行第几步 */
  pos = 0;
  /** 规则执行了几次 */
  ruleExecs = 0;
  /** 停用了的规则（连续做了没反应）的界面名 */
  readonly offRules = new Set<string>();
  /** 每条规则连续没反应的次数 */
  private readonly noChange = new Map<string, number>();
  /** 段内规则执行了几次 */
  private readonly localExecs = new Map<string, number>();
  private readonly execs: number[];

  constructor(readonly segment: ReplaySegment) {
    this.execs = segment.steps.map(() => 0);
  }

  /** 固定步骤都走完了 */
  get finished(): boolean {
    return this.pos >= this.segment.steps.length;
  }

  /** 所有规则都停用了 */
  get rulesOff(): boolean {
    return (this.segment.rules?.length ?? 0) > 0 && this.offRules.size >= this.segment.rules.length;
  }

  /** 段内规则各执行了几次（写进 run.json） */
  get localCounts(): Record<string, number> {
    return Object.fromEntries(this.localExecs);
  }

  /** 还有能用的画面规则（段内规则要在它的范围里、没超次数） */
  get hasRules(): boolean {
    return (this.segment.rules ?? []).some((r) => this.usable(r));
  }

  /** 规则的名字（停用、计数用）：段内规则带上范围，同一个界面可以有全局规则和几段段内规则 */
  static ruleKey(r: ReplayRule): string {
    return r.window ? `${r.screen}（${windowText(r.window)}）` : r.screen;
  }

  /** 这条规则现在能不能用 */
  private usable(r: ReplayRule): boolean {
    const key = Replayer.ruleKey(r);
    if (this.offRules.has(key)) return false;
    if (!r.window) return true;
    return this.pos >= r.window.from && this.pos <= r.window.to && (this.localExecs.get(key) ?? 0) < r.window.max;
  }

  /** 固定步骤走完、也没有规则：回放帮不上了 */
  get exhausted(): boolean {
    return this.finished && !this.hasRules;
  }

  /** 这一帧对上了哪条画面规则；对不上返回 null。段内规则和全局规则都对上时，段内规则优先 */
  pickRule(hash: string): RulePick | null {
    let best: (RulePick & { local: boolean }) | null = null;
    for (const rule of this.segment.rules ?? []) {
      const local = !!rule.window;
      if (!this.usable(rule)) continue;
      const dist = minDist(hash, rule.hashes);
      if (dist > (rule.dist ?? REPLAY_DIST)) continue;
      if (!best || (local && !best.local) || (local === best.local && dist < best.dist)) best = { rule, dist, local };
    }
    return best && { rule: best.rule, dist: best.dist };
  }

  /** 执行了一次规则；changed：画面有没有明显变化。返回这条规则是不是因此停用了 */
  ruleDone(rule: ReplayRule, changed: boolean): boolean {
    this.ruleExecs += 1;
    const key = Replayer.ruleKey(rule);
    if (rule.window) this.localExecs.set(key, (this.localExecs.get(key) ?? 0) + 1);
    const n = changed ? 0 : (this.noChange.get(key) ?? 0) + 1;
    this.noChange.set(key, n);
    if (n < RULE_MAX_NO_CHANGE) return false;
    this.offRules.add(key);
    return true;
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
