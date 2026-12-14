/**
 * 游戏脚本（自动脚本的规则部分）：每个游戏每个目标一份 TypeScript，存在 autoscripts/<appId>/<goalId>/script.ts，
 * 由模型读人类演示和跑过的局写出来（游戏差异都在脚本和模板里，这里的代码所有游戏通用）。
 *
 * 脚本拿到一个 Game，只能通过它看画面（截图、模板、引导标识、上报的等级）和操作（点击、拖动、等待），
 * 拿不到 page，只靠截图和鼠标，不依赖游戏框架。认不出的画面交给 AI（g.ai），AI 做完一步再回到脚本。
 *
 * 脚本的写法（推荐写成规则表，见 rules.ts；规则表也是一个这样的函数）：
 *   import type { Game } from "../../../src/script/game.js";
 *   export default async function (g: Game) { ... }                 // 没写 steps 的目标
 *   export const steps = { stepId: async (g: Game) => { ... } };    // 分步目标：每一步一个函数
 *
 * 成功条件满足（上报）、收到停止、到上限时，g 的任何操作都会抛出 ScriptStop，脚本不用自己判断；
 * 脚本函数返回（或抛出别的错误）时，这一步剩下的部分交给 AI。
 */
import type { Action } from "../browser.js";
import type { Frame } from "../frames.js";
import type { GuideHit, Guides } from "../guide.js";
import { dhash, hamming } from "../hash.js";
import type { Hit, Img, Templates } from "./templates.js";

/** 成功、停止、到上限：脚本里的任何操作都抛它，跑局的主循环接住后照常收尾 */
export class ScriptStop extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export type ScriptFn = (g: Game) => Promise<void>;

/** 跑局的主循环（main.ts）提供给脚本的能力 */
export interface Host {
  /** 截图像素 / 视口 CSS 像素 */
  scale: number;
  /** 当前画面（上一个动作之后等稳定的那一帧） */
  frame(): Frame;
  /** 等画面稳定，截一帧，作为当前画面 */
  settle(): Promise<Frame>;
  /** 立即截一帧（不等稳定），作为当前画面 */
  grab(): Promise<Frame>;
  /**
   * 执行一个动作（视口 CSS 像素）并记一步：截图、json、记忆、日志；返回动作前后的画面变化。
   * info.region（截图像素 [x, y, 宽, 高]）给了时，整屏变化小于 NO_CHANGE 还要算这块的变化（local）
   */
  act(action: Action, label: string, info: object): Promise<{ diff: number; local?: number }>;
  /** 问 AI 做一步（对着当前画面），记一步；info.state 是这一刻的脚本状态（记进帧里，train 的用例用） */
  ai(why: string, info?: { state?: object }): Promise<void>;
  /** 应该停下的原因（成功条件有结果、收到停止、到上限）；没有返回 null */
  stop(): string | null;
  /** 上报的等级 */
  level(): number | null;
  wait(ms: number): Promise<void>;
  /** 现在的时间（毫秒）；空跑时是虚拟时钟（wait 往前拨），不写就是 Date.now */
  now?(): number;
  log(text: string): void;
  templates: Templates;
  guides: Guides | null;
}

/** 同一个目标连续点了几次画面都没反应，就交给 AI 看一眼 */
const MAX_NO_CHANGE = 4;
/** 动作后整屏变化低于它算没反应（还要看点的那块，见 LOCAL_CHANGE） */
export const NO_CHANGE = 0.03;
/**
 * 整屏没怎么变时，点的那块变化超过它也算有反应：开盲盒、勾选框这类点击只改一小块，整屏只变 2%～3%。
 * 实测（shinchan）：开盲盒那块 67%～71%，对话框▽没点到 0%～5%
 */
export const LOCAL_CHANGE = 0.3;
/** 点模板时，看模板框四周放出这么多像素 */
const TAP_REGION_PAD = 10;
/** 点坐标、引导标识时，看以点击点为中心这么大的方块 */
const TAP_REGION_SIZE = 120;

/** 点击后要看有没有变化的那块（截图像素）：模板框放大一点；没有框就以点击点为中心取一块 */
export function tapRegion(at: { box?: [number, number, number, number] | null; x: number; y: number }): [number, number, number, number] {
  if (at.box) return [at.box[0] - TAP_REGION_PAD, at.box[1] - TAP_REGION_PAD, at.box[2] + 2 * TAP_REGION_PAD, at.box[3] + 2 * TAP_REGION_PAD];
  const h = TAP_REGION_SIZE / 2;
  return [at.x - h, at.y - h, TAP_REGION_SIZE, TAP_REGION_SIZE];
}

/** 点了有没有反应：整屏变了，或者点的那块变了 */
export const responded = (diff: number, local?: number | null) => diff >= NO_CHANGE || (typeof local === "number" && local >= LOCAL_CHANGE);
/** 认不出的画面静止多久（游戏在等操作）就交给 AI */
const UNKNOWN_STILL_MS = 6000;
/** 认不出的画面最多等多久（一直在动：加载、过场）就交给 AI */
const UNKNOWN_MAX_MS = 60_000;
/** 两帧指纹差不超过它算画面没动（原地循环的动画、打字） */
const STILL_HASH_DIST = 16;
/**
 * 规则一直对得上、却一直不动手（规则里只在 sleep、等计数）时的保护：
 * 画面静止这么久还没动过手，交给 AI（认错了画面、没见过的弹窗，比如把商店的白面板认成吹气框）
 */
const STALL_STILL_MS = 30_000;
/** 画面一直在动（战斗、动画）时放宽到这么久没动手才交给 AI */
const STALL_MAX_MS = 180_000;

/** 一帧画面：按需匹配模板，结果缓存 */
export class View {
  private img: Img | null = null;
  private readonly cache = new Map<string, Hit[]>();
  private guideHit: GuideHit | null | undefined;
  private hashValue: string | null = null;

  constructor(
    readonly frame: Frame,
    private readonly templates: Templates,
    private readonly guides: Guides | null,
  ) {}

  private async image(): Promise<Img> {
    this.img ??= await this.templates.image(this.frame.png);
    return this.img;
  }

  /** 最像的一处，没找到返回 null */
  async find(name: string): Promise<Hit | null> {
    return (await this.findAll(name, false))[0] ?? null;
  }

  async has(name: string): Promise<boolean> {
    return (await this.find(name)) !== null;
  }

  /** 第一个找到的模板的名字（按给的顺序），都没有返回 null */
  async which(...names: string[]): Promise<string | null> {
    for (const n of names) if (await this.has(n)) return n;
    return null;
  }

  /** 所有不重叠的（从上到下、从左到右） */
  async findAll(name: string, all = true): Promise<Hit[]> {
    const key = `${all ? "all" : "one"}:${name}`;
    let r = this.cache.get(key);
    if (!r) {
      r = this.templates.search(await this.image(), name, { all });
      this.cache.set(key, r);
    }
    return r;
  }

  /** 引导标识（手指等，autoscripts/<appId>/guides/），没有返回 null */
  async guide(): Promise<GuideHit | null> {
    if (this.guideHit === undefined) this.guideHit = this.guides?.active ? await this.guides.find(this.frame.png) : null;
    return this.guideHit;
  }

  async hash(): Promise<string> {
    this.hashValue ??= await dhash(this.frame.png);
    return this.hashValue;
  }

  dispose(): void {
    this.img?.delete();
    this.img = null;
  }
}

export type Target = Hit | GuideHit | { x: number; y: number };

export class Game {
  private view: View | null = null;
  private noChange = new Map<string, number>();
  /** 认不出的画面：从什么时候开始、静止的起点 */
  private unknownSince = 0;
  private stillHash: string | null = null;
  private stillSince = 0;
  /** 上一次动手（点、拖、交给 AI）的时间；0 = 还没开始算 */
  private actedAt = 0;
  /** 没动手期间画面静止的起点和指纹 */
  private idleHash: string | null = null;
  private idleStillSince = 0;
  /** 脚本自己的计数（g.count("建造")），给日志和脚本判断用 */
  readonly counts = new Map<string, number>();
  /** 规则表（rules.ts）：正在做的规则，点击的步骤记下它 */
  rule: string | null = null;
  /** 规则表：每条规则用了几次（含认不出画面的次数） */
  readonly ruleHits = new Map<string, number>();

  /** 规则表：脚本自己的状态（rules.ts 的 s），活的引用；每一步动手时抄一份记进帧里 */
  state: object | null = null;
  /** 规则表：开跑时用它盖在初始状态上（train 的用例单帧复查时，还原这一帧当时的状态） */
  seedState: object | null = null;

  constructor(private readonly host: Host) {}

  /** 这一刻脚本状态的副本（只留能存成 JSON 的）；没有状态返回 undefined */
  private stateCopy(): object | undefined {
    if (!this.state) return undefined;
    try {
      return JSON.parse(JSON.stringify(this.state)) as object;
    } catch {
      return undefined;
    }
  }

  /** 成功条件有结果、收到停止、到上限就抛 ScriptStop */
  check(): void {
    const why = this.host.stop();
    if (why) throw new ScriptStop(why);
  }

  /** 上报的等级（还没收到时 null） */
  get level(): number | null {
    return this.host.level();
  }

  /** 等画面稳定后看一眼 */
  async look(): Promise<View> {
    this.check();
    return this.setView(await this.host.settle());
  }

  /** 立即看一眼（不等稳定）：等某个东西出现时轮询用 */
  async peek(): Promise<View> {
    this.check();
    return this.setView(await this.host.grab());
  }

  private setView(f: Frame): View {
    this.view?.dispose();
    this.view = new View(f, this.host.templates, this.host.guides);
    return this.view;
  }

  /**
   * 点一下。target：模板命中、引导标识、截图像素坐标 {x, y}，或模板名（在当前画面上找，找不到抛错）。
   * 同一条规则连续点了 MAX_NO_CHANGE 次画面都没反应，交给 AI 看一眼。返回画面变化。
   * 计数按规则名（没有规则表时按 label）：脚本里的 label 常带计数（"吹气框 推进 12"），按 label 会永远数不到头。
   */
  async tap(target: Target | string, label: string): Promise<number> {
    this.check();
    let t: Target;
    if (typeof target === "string") {
      const v = this.view ?? (await this.look());
      const hit = await v.find(target);
      if (!hit) throw new Error(`画面上没找到「${target}」`);
      t = hit;
    } else t = target;
    const { x, y, info } = pointOf(t);
    const s = this.host.scale;
    const action: Action = { type: "click", x: Math.round(x / s), y: Math.round(y / s) };
    const key = this.rule ?? label;
    const region = tapRegion({ box: "cx" in t ? [t.x, t.y, t.w, t.h] : null, x, y });
    const { diff, local } = await this.host.act(action, label, this.withRule({ ...info, region }));
    this.afterAction(key, diff, local);
    if ((this.noChange.get(key) ?? 0) >= MAX_NO_CHANGE) {
      this.noChange.set(key, 0);
      await this.ai(`脚本连续 ${MAX_NO_CHANGE} 次按规则「${key}」点「${label}」画面都没反应（整屏和点的那块都没变）`);
    }
    return diff;
  }

  /** 拖动（截图像素） */
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, label: string): Promise<number> {
    this.check();
    const s = this.host.scale;
    const r = (v: number) => Math.round(v / s);
    const { diff } = await this.host.act({ type: "drag", x: r(from.x), y: r(from.y), toX: r(to.x), toY: r(to.y) }, label, this.withRule({ from, to }));
    this.afterAction(this.rule ?? label, diff);
    return diff;
  }

  private afterAction(key: string, diff: number, local?: number): void {
    this.noChange.set(key, responded(diff, local) ? 0 : (this.noChange.get(key) ?? 0) + 1);
    this.unknownSince = 0;
    this.markActed();
    this.view?.dispose();
    this.view = null;
  }

  /** 等一会儿（不记步） */
  async sleep(ms: number): Promise<void> {
    this.check();
    await this.host.wait(ms);
    this.check();
  }

  /** 等某个模板出现，最多等 timeoutMs；出现了返回命中，超时返回 null */
  async waitFor(name: string | string[], timeoutMs: number, pollMs = 500): Promise<Hit | null> {
    const names = Array.isArray(name) ? name : [name];
    const t0 = this.now();
    for (;;) {
      const v = await this.peek();
      for (const n of names) {
        const h = await v.find(n);
        if (h) return h;
      }
      if (this.now() - t0 >= timeoutMs) return null;
      await this.sleep(pollMs);
    }
  }

  /** 问 AI 做一步 */
  async ai(why: string): Promise<void> {
    this.check();
    this.unknownSince = 0;
    const state = this.stateCopy();
    await this.host.ai(why, state ? { state } : undefined);
    this.markActed();
    this.view?.dispose();
    this.view = null;
  }

  /**
   * 脚本认不出当前画面时调用：画面还在动就等一会儿（加载画面要等，就在脚本里写一条认加载模板的规则）；
   * 画面静止 UNKNOWN_STILL_MS（游戏在等操作）或者一直认不出超过 UNKNOWN_MAX_MS，就交给 AI 做一步。
   */
  async unknown(v: View, why = "脚本认不出这个画面"): Promise<void> {
    const now = this.now();
    const h = await v.hash();
    if (!this.unknownSince) {
      this.unknownSince = now;
      this.stillHash = h;
      this.stillSince = now;
    } else if (this.stillHash && hamming(h, this.stillHash) > STILL_HASH_DIST) {
      this.stillHash = h;
      this.stillSince = now;
    }
    if (now - this.unknownSince >= UNKNOWN_MAX_MS) return this.ai(`${why}（等了 ${UNKNOWN_MAX_MS / 1000} 秒）`);
    if (now - this.stillSince >= UNKNOWN_STILL_MS) return this.ai(`${why}（画面 ${UNKNOWN_STILL_MS / 1000} 秒没动）`);
    await this.sleep(1000);
  }

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private markActed(): void {
    this.actedAt = this.now();
    this.idleHash = null;
    this.idleStillSince = 0;
  }

  /**
   * 规则表每一圈对上规则后调用：规则一直对得上、却很久没动手，返回交给 AI 的原因；没事返回 null。
   * 画面静止 STALL_STILL_MS 没动手，或者画面在动但 STALL_MAX_MS 没动手。
   */
  async stalled(v: View, rule: string): Promise<string | null> {
    const now = this.now();
    if (!this.actedAt) this.actedAt = now;
    const h = await v.hash();
    if (!this.idleHash || hamming(h, this.idleHash) > STILL_HASH_DIST) {
      this.idleHash = h;
      this.idleStillSince = now;
    }
    if (now - this.idleStillSince >= STALL_STILL_MS && now - this.actedAt >= STALL_STILL_MS)
      return `规则「${rule}」一直对得上，但画面 ${STALL_STILL_MS / 1000} 秒没动、脚本也没动手（可能认错了画面）`;
    if (now - this.actedAt >= STALL_MAX_MS) return `规则「${rule}」一直对得上，但 ${STALL_MAX_MS / 1000} 秒没动手`;
    return null;
  }

  /** 计数：g.count("建造") 加一并返回新值；g.counts.get("建造") 只读 */
  count(key: string): number {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }

  log(text: string): void {
    this.host.log(text);
  }

  /** 规则表用：记下要做哪条规则 */
  hitRule(name: string): void {
    this.rule = name;
    this.ruleHits.set(name, (this.ruleHits.get(name) ?? 0) + 1);
  }

  private withRule(info: object): object {
    const state = this.stateCopy();
    return { ...info, ...(this.rule ? { rule: this.rule } : {}), ...(state ? { state } : {}) };
  }
}

function pointOf(t: Target): { x: number; y: number; info: object } {
  if ("cx" in t) return { x: t.cx, y: t.cy, info: { template: t.name, diff: t.diff, box: [t.x, t.y, t.w, t.h] } };
  if ("guide" in t) return { x: t.x, y: t.y, info: { guide: t.guide.id, diff: t.diff } };
  return { x: t.x, y: t.y, info: {} };
}
