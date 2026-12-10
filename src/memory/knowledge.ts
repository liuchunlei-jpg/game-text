/**
 * 跨局知识：一款游戏（按 appId）玩过的局积累下来的经验，存在 knowledge/<appId>/。
 *
 * 游戏本身的知识，所有目标共用（用所有目标的局一起生成）：
 * - manifest.json     版本、生成时间、每个目标的来源局、是否经过 AI 整理
 * - screens.json      界面库：界面名 + 指纹（dHash）。认出"以前见过的界面"，让 AI 沿用同一个名字
 * - transitions.json  跳转图：在界面 A 做某个操作 → 到了界面 B，有效 / 无效次数
 * - facts.json        经验：AI 写下的 fact / screen 记忆，去重后保存
 *
 * 每个目标自己的知识，在 knowledge/<appId>/<goalId>/：
 * - route.json        通关路线：从这个目标成功的局总结出来的流程
 * - replay.json       回放脚本（replay.ts）；status.json 步骤标签；verify.json 最近一次验证的摘要（verify.ts）
 *
 * 生成知识用的局不在这里，在 runs/<appId>/<goalId>/demos/ 和 train/（不提交，见 paths.ts）。
 *
 * 只由 build-knowledge.ts 在本地生成；跑局（main.ts）时只读，不写回。
 * 全是 JSON，可以直接打开看、手动改，用 git 管版本。
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hamming } from "../hash.js";

/** 指纹距离（256 位里不同的位数）不超过它，就提示"像是以前见过的界面" */
export const MATCH_DIST = 20;
/** 候选界面和最像的那个相差不超过它，也一起给 AI */
const CANDIDATE_SPREAD = 10;
/** 不超过它、且界面类型相同，就当作同一个界面（名字记为别名） */
const MERGE_DIST = 8;
/** 跳过加载画面要求更严：实测同一个加载画面跨局最近 ≤ 12，和其他界面都在 91 以上（2026-12-09，不裁边） */
const LOADING_DIST = 16;
/** 每个界面最多存几个指纹；新指纹和已有的都很接近（≤3）就不存 */
const MAX_HASHES = 16;
const MAX_ALIASES = 20;
const MAX_FACTS = 300;
/** 跳转图按格子归并点击位置：截图宽分 6 列、高分 10 行 */
const GRID_COLS = 6;
const GRID_ROWS = 10;

export interface Manifest {
  appId: string;
  /** 版本：完整生成或只重新生成回放脚本时更新，形如 20261209-101500。跑局时记下它，验证时用它判断结果是否过期 */
  version: string;
  builtAt: string;
  /** 整理用的模型；没经过 AI 整理为 null */
  curatedBy: string | null;
  counts: { screens: number; transitions: number; facts: number; routes: number };
  /**
   * 每个目标用了哪些局（相对 runs/<appId>/<goalId>/，如 demos/<时间>-run、train/<时间>/round-1/explore/<时间>-run，至少有一步成功的）、每个 step 用了哪些局（这一步成功的），
   * 有没有生成路线
   */
  goals: Record<string, { sources: string[]; steps?: Record<string, string[]>; route: boolean }>;
}

export interface ScreenEntry {
  name: string;
  type: string;
  aliases: string[];
  hashes: string[];
  seen: number;
  /** 在这个界面上 AI 选过的动作类型次数，比如 { wait: 5, click: 1 } */
  actions: Record<string, number>;
}

export interface Transition {
  from: string;
  /** 动作类型 + 格子，比如 "click@1,9" */
  key: string;
  type: string;
  /** 最近一次的截图坐标和目标 */
  x: number | null;
  y: number | null;
  target: string;
  to: Record<string, number>;
  ok: number;
  fail: number;
}

export interface Fact {
  scope: "fact" | "screen";
  /** scope = screen 时是界面名（规范名） */
  screen: string | null;
  key: string | null;
  text: string;
  count: number;
  first: string;
  last: string;
}

export interface Route {
  /** goalId */
  goal: string;
  steps: string[];
}

export interface Match {
  entry: ScreenEntry;
  dist: number;
}

/** 所有目标共用的文件 */
const FILES = ["manifest", "screens", "transitions", "facts"] as const;
const ROUTE_FILE = "route.json";

export class Knowledge {
  manifest: Manifest | null = null;
  screens: ScreenEntry[] = [];
  transitions: Transition[] = [];
  facts: Fact[] = [];
  routes: Route[] = [];

  private constructor(
    readonly dir: string,
    /** 截图像素尺寸，用来把坐标归到格子 */
    private readonly shot: { width: number; height: number },
  ) {}

  /** 读取已有知识；目录不存在就是空的。fresh：不读，从空白开始 */
  static async load(dir: string, shot: { width: number; height: number }, fresh = false): Promise<Knowledge> {
    const k = new Knowledge(dir, shot);
    if (fresh) return k;
    const read = async (f: string) => {
      try {
        return JSON.parse(await readFile(join(dir, `${f}.json`), "utf8"));
      } catch {
        return undefined;
      }
    };
    const [manifest, screens, transitions, facts] = await Promise.all(FILES.map(read));
    k.manifest = manifest ?? null;
    k.screens = screens ?? [];
    k.transitions = transitions ?? [];
    k.facts = facts ?? [];
    for (const goal of await goalDirs(dir)) {
      const r = await read(join(goal, "route"));
      if (r?.steps?.length) k.routes.push({ goal, steps: r.steps });
    }
    return k;
  }

  /** 只由 build-knowledge.ts 调用。没有路线的目标，删掉它旧的 route.json */
  async save(manifest: Manifest): Promise<void> {
    this.manifest = manifest;
    await mkdir(this.dir, { recursive: true });
    const data = { manifest, screens: this.screens, transitions: this.transitions, facts: this.facts };
    for (const f of FILES) await writeFile(join(this.dir, `${f}.json`), JSON.stringify(data[f], null, 1) + "\n");
    for (const r of this.routes) {
      await mkdir(join(this.dir, r.goal), { recursive: true });
      await writeFile(join(this.dir, r.goal, ROUTE_FILE), JSON.stringify(r, null, 1) + "\n");
    }
    for (const goal of await goalDirs(this.dir)) {
      if (!this.routes.some((r) => r.goal === goal)) await rm(join(this.dir, goal, ROUTE_FILE), { force: true });
    }
  }

  get version(): string | null {
    return this.manifest?.version ?? null;
  }

  // ─────────────── 界面库：查询（跑局时用） ───────────────

  /** 按指纹找最像的已知界面；距离超过 maxDist 返回 null */
  identify(hash: string, maxDist = MATCH_DIST): Match | null {
    return this.candidates(hash, 1, maxDist)[0] ?? null;
  }

  /**
   * 候选界面：每个界面取最近的指纹，距离在 maxDist 内、且不比最好的远 CANDIDATE_SPREAD 以上，最多 limit 个。
   * 指纹分辨不出引导手指这类小变化（比如"战斗"和"战斗 + 引导点仲間"只差 5～15），所以把相近的都给 AI。
   */
  candidates(hash: string, limit = 3, maxDist = MATCH_DIST): Match[] {
    const all: Match[] = [];
    for (const entry of this.screens) {
      let dist = Infinity;
      for (const h of entry.hashes) dist = Math.min(dist, hamming(hash, h));
      if (dist <= maxDist) all.push({ entry, dist });
    }
    all.sort((a, b) => a.dist - b.dist);
    return all.filter((m) => m.dist <= all[0].dist + CANDIDATE_SPREAD).slice(0, limit);
  }

  /** 名字或别名对应的界面 */
  byName(name: string): ScreenEntry | undefined {
    return this.screens.find((s) => s.name === name || s.aliases.includes(name));
  }

  /**
   * 把 AI 给的界面名换成规范名（不修改知识）：名字或别名已知 → 规范名；
   * 名字新但指纹和某个同类型界面几乎一样 → 那个界面的名字；否则原样返回。
   */
  resolveName(hash: string, name: string, type: string): string {
    const e = this.byName(name);
    if (e) return e.name;
    const near = this.identify(hash, MERGE_DIST);
    return near && near.entry.type === type ? near.entry.name : name;
  }

  /**
   * 能不能不问 AI、直接等待：指纹几乎就是已知的加载画面，见过至少 2 次，且以前在它上面基本都选了 wait。
   */
  isKnownLoading(hash: string): Match | null {
    const m = this.identify(hash, LOADING_DIST);
    if (!m || m.entry.type !== "loading" || m.entry.seen < 2) return null;
    const total = Object.values(m.entry.actions).reduce((a, b) => a + b, 0);
    return (m.entry.actions.wait ?? 0) / Math.max(1, total) >= 0.8 ? m : null;
  }

  /** 这个界面上以前做过的操作和结果，给 AI 参考；按次数多的在前 */
  transitionsFrom(from: string, limit = 6): string[] {
    return this.transitions
      .filter((t) => t.from === from)
      .sort((a, b) => b.ok + b.fail - (a.ok + a.fail))
      .slice(0, limit)
      .map((t) => {
        const where = t.x !== null ? `(${Math.round(t.x)},${Math.round(t.y ?? 0)})` : "";
        const to = Object.entries(t.to)
          .sort((a, b) => b[1] - a[1])
          .map(([n, c]) => (n === from ? `留在原界面×${c}` : `「${n}」×${c}`))
          .join("、");
        return `${t.type}${where}「${t.target}」→ ${to}（有效 ${t.ok}/${t.ok + t.fail}）`;
      });
  }

  /** 和当前界面相关的经验在前，其余按确认次数；最多 n 条 */
  relevantFacts(screen: string | null, n = 6): string[] {
    const rank = (f: Fact) => f.count * 10 + (f.last > f.first ? 1 : 0);
    const forScreen = screen ? this.facts.filter((f) => f.scope === "screen" && f.screen === screen) : [];
    const general = this.facts.filter((f) => f.scope === "fact");
    return [...forScreen.sort((a, b) => rank(b) - rank(a)), ...general.sort((a, b) => rank(b) - rank(a))]
      .slice(0, n)
      .map((f) => (f.scope === "screen" ? `[${f.screen}] ${f.text}` : f.text));
  }

  /** 这个目标的通关路线（一行）；没有就是空数组 */
  routeLines(goal: string): string[] {
    const r = this.routes.find((r) => r.goal === goal);
    return r ? [r.steps.join(" → ")] : [];
  }

  // ─────────────── 生成（build-knowledge.ts 用） ───────────────

  /**
   * 记下一帧：AI 认定它是 name / type，动作是 actionType。返回规范名。
   * 名字已知 → 归到那个界面；名字新但指纹和某个同类型界面几乎一样 → 当作它的别名；否则新建。
   */
  learnScreen(hash: string, name: string, type: string, actionType: string): string {
    let e = this.byName(name);
    if (!e) {
      const near = this.identify(hash, MERGE_DIST);
      if (near && near.entry.type === type) {
        e = near.entry;
        if (e.aliases.length < MAX_ALIASES) e.aliases.push(name);
      }
    }
    if (!e) {
      e = { name, type, aliases: [], hashes: [], seen: 0, actions: {} };
      this.screens.push(e);
    }
    addHash(e, hash);
    e.seen += 1;
    e.actions[actionType] = (e.actions[actionType] ?? 0) + 1;
    return e.name;
  }

  private cell(x: number | null, y: number | null): string {
    if (x === null || y === null) return "";
    const c = Math.min(GRID_COLS - 1, Math.max(0, Math.floor((x / this.shot.width) * GRID_COLS)));
    const r = Math.min(GRID_ROWS - 1, Math.max(0, Math.floor((y / this.shot.height) * GRID_ROWS)));
    return `@${c},${r}`;
  }

  /** from、to 用规范名。ok：这一步有效（AI 判断预期达成，或画面大变化） */
  recordTransition(
    from: string,
    a: { type: string; x: number | null; y: number | null; target: string },
    to: string,
    ok: boolean,
  ): void {
    const key = a.type + this.cell(a.x, a.y);
    let t = this.transitions.find((t) => t.from === from && t.key === key);
    if (!t) {
      t = { from, key, type: a.type, x: a.x, y: a.y, target: a.target, to: {}, ok: 0, fail: 0 };
      this.transitions.push(t);
    }
    t.x = a.x;
    t.y = a.y;
    t.target = a.target;
    t.to[to] = (t.to[to] ?? 0) + 1;
    if (ok) t.ok += 1;
    else t.fail += 1;
  }

  addFact(scope: "fact" | "screen", key: string | null, text: string, screen: string | null, at: string): void {
    const norm = (s: string) => s.replace(/[\s，。、,.!！：:；;（）()「」]/g, "");
    const scr = scope === "screen" ? screen : null;
    const same = this.facts.find(
      (f) => f.scope === scope && f.screen === scr && ((key !== null && f.key === key) || norm(f.text) === norm(text)),
    );
    if (same) {
      same.text = text; // 同一个 key 以新的为准
      same.count += 1;
      same.last = at;
      return;
    }
    this.facts.push({ scope, screen: scr, key, text, count: 1, first: at, last: at });
    if (this.facts.length > MAX_FACTS) {
      // 丢掉被确认次数最少、最久没更新的
      this.facts.sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
      this.facts.length = MAX_FACTS;
    }
  }

  /** 把 members 合并成一个界面 into（into 必须在 members 里，且都是同一类型）；跳转和经验里的名字一起改 */
  mergeScreens(into: string, members: string[]): void {
    const target = this.screens.find((s) => s.name === into)!;
    const others = this.screens.filter((s) => s !== target && members.includes(s.name));
    for (const o of others) {
      for (const h of o.hashes) addHash(target, h);
      for (const a of [o.name, ...o.aliases]) if (!target.aliases.includes(a)) target.aliases.push(a);
      target.seen += o.seen;
      for (const [a, c] of Object.entries(o.actions)) target.actions[a] = (target.actions[a] ?? 0) + c;
    }
    target.aliases = target.aliases.slice(0, MAX_ALIASES);
    this.screens = this.screens.filter((s) => !others.includes(s));

    const rename = (n: string) => (members.includes(n) ? into : n);
    const merged: Transition[] = [];
    for (const t of this.transitions) {
      const from = rename(t.from);
      const to: Record<string, number> = {};
      for (const [n, c] of Object.entries(t.to)) to[rename(n)] = (to[rename(n)] ?? 0) + c;
      const same = merged.find((m) => m.from === from && m.key === t.key);
      if (same) {
        same.ok += t.ok;
        same.fail += t.fail;
        for (const [n, c] of Object.entries(to)) same.to[n] = (same.to[n] ?? 0) + c;
      } else merged.push({ ...t, from, to });
    }
    this.transitions = merged;
    for (const f of this.facts) if (f.screen) f.screen = rename(f.screen);
  }

  /** 把几条经验合成一条，文字用 text */
  mergeFacts(group: Fact[], text: string): void {
    const keep = group[0];
    // 整理时给 AI 看的经验带「[界面「X」] 」前缀，合并的文字常把它抄进来；界面已经记在 screen 里
    keep.text = text.replace(/^\s*\[界面「[^」]*」\]\s*/, "");
    keep.key = group.find((f) => f.key !== null)?.key ?? null;
    keep.count = group.reduce((a, f) => a + f.count, 0);
    keep.first = group.map((f) => f.first).sort()[0];
    keep.last = group.map((f) => f.last).sort().at(-1)!;
    const drop = new Set(group.slice(1));
    this.facts = this.facts.filter((f) => !drop.has(f));
  }
}

/**
 * 只更新版本号（只重新生成回放脚本时用）：返回新版本；还没有 manifest.json 时返回 null。
 * builtAt 仍是完整生成的时间，replayBuiltAt 记这次的时间。
 */
export async function bumpManifest(dir: string, version: string): Promise<string | null> {
  const path = join(dir, "manifest.json");
  let m: Manifest & { replayBuiltAt?: string };
  try {
    m = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
  m.version = version;
  m.replayBuiltAt = new Date().toISOString();
  await writeFile(path, JSON.stringify(m, null, 1) + "\n");
  return version;
}

/** knowledge/<appId>/ 下的目标目录名 */
async function goalDirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function addHash(e: ScreenEntry, hash: string): void {
  if (e.hashes.every((h) => hamming(h, hash) > 3)) {
    e.hashes.push(hash);
    if (e.hashes.length > MAX_HASHES) e.hashes.shift();
  }
}
