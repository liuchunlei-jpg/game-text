/**
 * 跨局知识：同一款游戏玩过的局积累下来的经验，存在 knowledge/<game>/，下一局开始时读入。
 *
 * - screens.json      界面库：界面名 + 指纹（dHash）。认出"以前见过的界面"，让 AI 沿用同一个名字
 * - transitions.json  跳转图：在界面 A 做某个操作 → 到了界面 B，成功 / 失败次数
 * - facts.json        经验：AI 写下的 fact / screen 记忆，去重后保存
 *
 * 全是本地 JSON，可以直接打开看、手动改、删掉重来。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hamming } from "../hash.js";

/** 指纹距离（256 位里不同的位数）不超过它，就提示"像是以前见过的界面" */
export const MATCH_DIST = 20;
/** 候选界面和最像的那个相差不超过它，也一起给 AI */
const CANDIDATE_SPREAD = 10;
/** 不超过它、且界面类型相同，学习时并到同一个界面（名字记为别名） */
const MERGE_DIST = 8;
/** 跳过加载画面要求更严：实测加载画面之间 0～15，和其他界面都在 98 以上 */
const LOADING_DIST = 12;
/** 每个界面最多存几个指纹；新指纹和已有的都很接近（≤3）就不存 */
const MAX_HASHES = 12;
const MAX_ALIASES = 10;
const MAX_FACTS = 300;
/** 跳转图按格子归并点击位置：截图宽分 6 列、高分 10 行 */
const GRID_COLS = 6;
const GRID_ROWS = 10;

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

export interface Match {
  entry: ScreenEntry;
  dist: number;
}

export class Knowledge {
  screens: ScreenEntry[] = [];
  transitions: Transition[] = [];
  facts: Fact[] = [];

  private constructor(
    readonly dir: string,
    /** 截图像素尺寸，用来把坐标归到格子 */
    private readonly shot: { width: number; height: number },
  ) {}

  /** fresh：不读已有文件，从空白开始（save 时覆盖） */
  static async load(dir: string, shot: { width: number; height: number }, fresh = false): Promise<Knowledge> {
    const k = new Knowledge(dir, shot);
    const read = async <T>(f: string, empty: T): Promise<T> => {
      if (fresh) return empty;
      try {
        return JSON.parse(await readFile(join(dir, f), "utf8")) as T;
      } catch {
        return empty;
      }
    };
    k.screens = await read("screens.json", []);
    k.transitions = await read("transitions.json", []);
    k.facts = await read("facts.json", []);
    return k;
  }

  async save(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, "screens.json"), JSON.stringify(this.screens, null, 1));
    await writeFile(join(this.dir, "transitions.json"), JSON.stringify(this.transitions, null, 1));
    await writeFile(join(this.dir, "facts.json"), JSON.stringify(this.facts, null, 1));
  }

  // ─────────────── 界面库 ───────────────

  /** 按指纹找最像的已知界面；距离超过 MATCH_DIST 返回 null */
  identify(hash: string, maxDist = MATCH_DIST): Match | null {
    let best: Match | null = null;
    for (const entry of this.screens) {
      for (const h of entry.hashes) {
        const dist = hamming(hash, h);
        if (dist <= maxDist && (!best || dist < best.dist)) best = { entry, dist };
      }
    }
    return best;
  }

  /**
   * 候选界面：每个界面取最近的指纹，距离在 MATCH_DIST 内、且不比最好的远 CANDIDATE_SPREAD 以上，最多 3 个。
   * 指纹分辨不出引导手指这类小变化（比如"战斗"和"战斗 + 引导点仲間"只差 5～15），所以把相近的都给 AI。
   */
  candidates(hash: string, limit = 3): Match[] {
    const all: Match[] = [];
    for (const entry of this.screens) {
      let dist = Infinity;
      for (const h of entry.hashes) dist = Math.min(dist, hamming(hash, h));
      if (dist <= MATCH_DIST) all.push({ entry, dist });
    }
    all.sort((a, b) => a.dist - b.dist);
    return all.filter((m) => m.dist <= all[0].dist + CANDIDATE_SPREAD).slice(0, limit);
  }

  /** 名字或别名对应的界面 */
  byName(name: string): ScreenEntry | undefined {
    return this.screens.find((s) => s.name === name || s.aliases.includes(name));
  }

  /** 统一界面名：已知的别名换成规范名 */
  canonical(name: string): string {
    return this.byName(name)?.name ?? name;
  }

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
    if (e.hashes.every((h) => hamming(h, hash) > 3)) {
      e.hashes.push(hash);
      if (e.hashes.length > MAX_HASHES) e.hashes.shift();
    }
    e.seen += 1;
    e.actions[actionType] = (e.actions[actionType] ?? 0) + 1;
    return e.name;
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

  // ─────────────── 跳转图 ───────────────

  private cell(x: number | null, y: number | null): string {
    if (x === null || y === null) return "";
    const c = Math.min(GRID_COLS - 1, Math.max(0, Math.floor((x / this.shot.width) * GRID_COLS)));
    const r = Math.min(GRID_ROWS - 1, Math.max(0, Math.floor((y / this.shot.height) * GRID_ROWS)));
    return `@${c},${r}`;
  }

  /** from、to 用规范名。ok：画面按预期变化了 */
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
        return `${t.type}${where}「${t.target}」→ ${to}（成功 ${t.ok}/${t.ok + t.fail}）`;
      });
  }

  // ─────────────── 经验 ───────────────

  addFact(scope: "fact" | "screen", key: string | null, text: string, screen: string | null): void {
    const now = new Date().toISOString();
    const norm = (s: string) => s.replace(/[\s，。、,.!！：:；;（）()「」]/g, "");
    const scr = scope === "screen" ? screen : null;
    const same = this.facts.find(
      (f) =>
        f.scope === scope &&
        f.screen === scr &&
        ((key !== null && f.key === key) || norm(f.text) === norm(text)),
    );
    if (same) {
      same.text = text; // 同一个 key 以新的为准
      same.count += 1;
      same.last = now;
      return;
    }
    this.facts.push({ scope, screen: scr, key, text, count: 1, first: now, last: now });
    if (this.facts.length > MAX_FACTS) {
      // 丢掉被确认次数最少、最久没更新的
      this.facts.sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
      this.facts.length = MAX_FACTS;
    }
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
}
