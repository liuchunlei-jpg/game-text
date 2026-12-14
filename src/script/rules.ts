/**
 * 规则表：游戏脚本的推荐写法。脚本就是"看一眼画面 → 从上往下找第一条认得出的规则 → 做它 → 再看一眼"的循环，
 * 一条规则都对不上就 g.unknown()（等画面，静止太久交给 AI）；对得上但很久没动手也交给 AI（g.stalled）。
 *
 *   import { script, tap, rule, type Ctx } from "../../../src/script/rules.js";
 *
 *   export default script({
 *     state: { built: 0 },                       // 脚本自己的状态，每次跑复制一份
 *     rules: [
 *       tap("start", { name: "スタート" }),          // 认出模板 start 就点它
 *       tapGuide(),                               // 引导手指 / ✓
 *       tap(["next", "next-cloud"], { name: "对话 ∨" }),   // 几个模板认出任一个（按顺序取第一个）
 *       tap("bonus", { at: { x: 416, y: 994 } }),   // 认出 bonus，点固定位置
 *       tap("go", { when: (s) => s.built < 2, then: (s) => s.built++ }),
 *       rule("建造面板", "build-panel", async ({ g, v, s, hit }) => { ... }),   // 带状态的逻辑照样写代码
 *     ],
 *   });
 *
 * 每条规则有名字（不能重名）：点击的步骤记下是哪条规则点的，跑完统计每条规则用了几次、几次认不出画面（Game.ruleHits），
 * 写进局的 run.json 和报告，用来看哪条规则没用上、哪些画面还在交给 AI。
 */
import type { GuideHit } from "../guide.js";
import type { Game, ScriptFn, Target, View } from "./game.js";
import type { Hit } from "./templates.js";

/** 一条规则都对不上时记到 ruleHits 里的名字 */
export const UNKNOWN_RULE = "（认不出）";

/** 规则认画面：模板名、几个模板名（按顺序取第一个找到的），或者自己找（返回 null 表示没认出） */
export type See = string | string[] | ((v: View) => Promise<Hit | GuideHit | null>);

export interface Ctx<S, H = Hit | GuideHit | null> {
  g: Game;
  v: View;
  s: S;
  /** see 认出的东西；没写 see 的规则是 null */
  hit: H;
}

export interface Rule<S> {
  name: string;
  /** 看到什么才用这条规则；不写就只看 when */
  see?: See;
  /** 状态条件，先于 see 判断（不满足就不去匹配模板） */
  when?: (s: S) => boolean;
  do: (c: Ctx<S>) => Promise<unknown>;
}

export interface TapOpts<S> {
  /** 规则名，也是点击的标签；默认是模板名 */
  name?: string;
  /** 点击标签随认出的东西变（比如引导标识的种类）；默认就是 name */
  label?: (hit: Hit | GuideHit) => string;
  /** 不点认出的位置，点这个固定位置（截图像素） */
  at?: { x: number; y: number };
  when?: (s: S) => boolean;
  /** 点完之后改状态 */
  then?: (s: S, hit: Hit | GuideHit) => void;
}

const nameOf = (see: See): string => (typeof see === "string" ? see : Array.isArray(see) ? see[0] : "");

/** 认出就点 */
export function tap<S>(see: See, opts: TapOpts<S> = {}): Rule<S> {
  const name = opts.name ?? nameOf(see);
  if (!name) throw new Error("tap() 自己找的规则要写 name");
  return {
    name,
    see,
    when: opts.when,
    do: async ({ g, s, hit }) => {
      const h = hit!;
      await g.tap(opts.at ?? (h as Target), opts.label?.(h) ?? name);
      opts.then?.(s, h);
    },
  };
}

/** 引导标识（手指、✓，autoscripts/<appId>/guides/）：照着点 */
export function tapGuide<S>(opts: Omit<TapOpts<S>, "at"> = {}): Rule<S> {
  return tap<S>((v) => v.guide(), {
    name: "引导",
    label: (h) => ("guide" in h ? `引导${h.guide.kind}` : "引导"),
    ...opts,
  });
}

/** 自己写做什么的规则 */
export function rule<S>(name: string, see: See | null, fn: (c: Ctx<S>) => Promise<unknown>, opts: { when?: (s: S) => boolean } = {}): Rule<S> {
  return { name, see: see ?? undefined, when: opts.when, do: fn };
}

/** 日志用：规则 × 次数，次数多的在前 */
export function formatRuleHits(hits: Map<string, number> | Record<string, number>): string {
  const e = hits instanceof Map ? [...hits] : Object.entries(hits);
  return e
    .sort((a, b) => b[1] - a[1])
    .map(([n, c]) => `${n} ×${c}`)
    .join("、");
}

async function match(v: View, see: See): Promise<Hit | GuideHit | null> {
  if (typeof see === "function") return see(v);
  for (const n of Array.isArray(see) ? see : [see]) {
    const h = await v.find(n);
    if (h) return h;
  }
  return null;
}

/**
 * 初始状态上盖一份记下来的状态（帧里存的是 JSON）：只盖初始状态里有的、而且本来就是 JSON 存得下的字段
 * （Map、Set、Date 这类存不下，保持初始值）；脚本后来新加的字段也保持初始值。
 */
export function seededState<S extends object>(initial: S, seed: object | null | undefined): S {
  const s = structuredClone(initial) as Record<string, unknown>;
  if (!seed) return s as S;
  const plain = (v: unknown) => v === null || typeof v !== "object" || Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype;
  for (const [k, v] of Object.entries(seed)) if (k in s && plain(s[k])) s[k] = structuredClone(v);
  return s as S;
}

/** 规则表 → 脚本函数 */
export function script<S extends object>(def: { state: S; rules: Rule<S>[] }): ScriptFn & { rules: Rule<S>[]; state: S } {
  const seen = new Set<string>();
  for (const r of def.rules) {
    if (seen.has(r.name)) throw new Error(`规则重名：${r.name}`);
    seen.add(r.name);
  }
  const fn = async (g: Game) => {
    const s = seededState(def.state, g.seedState);
    g.state = s;
    for (;;) {
      const v = await g.look();
      let fired: Rule<S> | null = null;
      let hit: Hit | GuideHit | null = null;
      for (const r of def.rules) {
        if (r.when && !r.when(s)) continue;
        if (r.see) {
          hit = await match(v, r.see);
          if (!hit) continue;
        }
        fired = r;
        break;
      }
      if (!fired) {
        g.hitRule(UNKNOWN_RULE);
        try {
          await g.unknown(v);
        } finally {
          g.rule = null;
        }
        continue;
      }
      // 规则一直对得上却很久没动手（只在等）：多半认错了画面，交给 AI 看一眼
      const stall = await g.stalled(v, fired.name);
      if (stall) {
        g.hitRule(UNKNOWN_RULE);
        try {
          await g.ai(stall);
        } finally {
          g.rule = null;
        }
        continue;
      }
      g.hitRule(fired.name);
      try {
        await fired.do({ g, v, s, hit });
      } finally {
        g.rule = null;
      }
    }
  };
  return Object.assign(fn, { rules: def.rules, state: def.state });
}
