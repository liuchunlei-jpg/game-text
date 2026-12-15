/**
 * 卡住检测 + 逐级自救。
 *
 * 检测（只看上次自救 / 上次有进展之后的步）：
 * - 重复：最近 5 步里同一界面、同一操作、位置相近出现 3 次
 * - 来回：最近 6 步只在两个界面之间来回切换
 * - 落空：连续 4 步（不算 wait）AI 自己判断预期没达成
 * - 干等：AI 连续 12 步都选了等待
 * - 没进展：AI 已经决策了 10 步还没有进展（不管画面变了多少、AI 怎么自评）；自救以后再有 5 步没进展就升级
 *
 * 正在战斗、还没打太久时先不自救（BATTLE_GRACE）。
 * 自救逐级升级，每升一级就清空检测窗口，要攒够新证据才会再升（做法在 src/main.ts 的 recover）：
 * 1 观察（停手连拍，把一直在动的小块框给 AI）  2 回主界面  3 一处一处探索  4 刷新页面  5 停止
 * 有进展就降回 0 级。进展只认和目标有关的变化（src/main.ts 的 aiStep）：本局新的上报类型或等级提升、
 * 这一步成功条件多满足了一项、进入这一步没见过的画面（指纹判断，不看 AI 起的界面名）。
 */
import type { StepRecord } from "./memory/run.js";

const REPEAT_WINDOW = 5;
const REPEAT_LIMIT = 3;
/** 视口像素；比较的是截图坐标，要乘 scale */
const REPEAT_NEAR_PX = 30;
const OSCILLATE_WINDOW = 6;
const UNMET_LIMIT = 4;
const WAIT_LIMIT = 12;
/** 2026-12-15 基线局离线回放定的（temp/replay-progress.mts），8 步在 arifure 正常的局里也会触发 */
const NO_PROGRESS_LIMIT = 10;
/**
 * 战斗中游戏自己在推进（自动战斗、一轮轮选技能），画面指纹又差不多，容易被当成卡住：
 * 当前画面是战斗、而且连续战斗（中间夹的剧情对话、AI 调用失败不算打断）不到这么多步时，先不自救。
 * hotd 第一个任务的战斗约 40 步。
 */
const BATTLE_GRACE = 40;
/** 已经在自救（1 级以上）时，再有这么多步没进展就升级 */
const NO_PROGRESS_AFTER_RECOVER = 5;

export interface StuckSign {
  kind: "repeat" | "oscillate" | "unmet" | "waiting" | "noprogress";
  detail: string;
  /** 卡住期间做过的操作，提醒 AI 时列出来 */
  tried: string[];
}

export class StuckDetector {
  /** 当前自救级别 0～5 */
  level = 0;
  /** 只看这一步之后的记录 */
  private since = 0;

  constructor(private readonly scale: number) {}

  /** 有进展：降回 0 级，之前的记录不再算 */
  progress(step: number): void {
    this.level = 0;
    this.since = step - 1;
  }

  /** 正在战斗、还没打太久：这次先不自救（调用方接着调 hold） */
  inBattle(all: StepRecord[]): boolean {
    const decided = all.filter((r) => !r.auto);
    if (decided[decided.length - 1]?.screenType !== "battle") return false;
    let run = 0;
    for (let i = decided.length - 1; i >= 0 && ["battle", "story", "error"].includes(decided[i].screenType); i--) run++;
    return run < BATTLE_GRACE;
  }

  /** 不升级，只清空检测窗口（战斗中先不自救） */
  hold(step: number): void {
    this.since = step;
  }

  /** 升一级自救，返回新级别 */
  escalate(step: number): number {
    this.level = Math.min(5, this.level + 1);
    this.since = step;
    return this.level;
  }

  /** 上次进展（或上次升级）之后 AI 决策了几步 */
  idle(all: StepRecord[]): number {
    return all.filter((r) => r.step > this.since && !r.auto).length;
  }

  check(all: StepRecord[]): StuckSign | null {
    const recs = all.filter((r) => r.step > this.since);
    const decided = recs.filter((r) => !r.auto);
    const tried = (rs: StepRecord[]) => [...new Set(rs.map((r) => `${r.screen}：${r.action}`))].slice(-5);

    // 重复
    const last = decided[decided.length - 1];
    if (last && last.actType !== "wait") {
      const win = decided.slice(-REPEAT_WINDOW);
      const near = REPEAT_NEAR_PX * this.scale;
      const same = win.filter(
        (r) =>
          r.screen === last.screen &&
          r.actType === last.actType &&
          (r.x === null || last.x === null || Math.hypot(r.x - last.x, (r.y ?? 0) - (last.y ?? 0)) <= near),
      );
      if (same.length >= REPEAT_LIMIT) {
        return {
          kind: "repeat",
          detail: `最近 ${win.length} 步里已经 ${same.length} 次在「${last.screen}」做同样的操作（${last.action}），没有明显进展`,
          tried: tried(same),
        };
      }
    }

    // 来回
    const osc = recs.slice(-OSCILLATE_WINDOW);
    if (osc.length === OSCILLATE_WINDOW) {
      const names = [...new Set(osc.map((r) => r.screen))];
      const switches = osc.filter((r, i) => i > 0 && r.screen !== osc[i - 1].screen).length;
      if (names.length === 2 && switches >= 4) {
        return {
          kind: "oscillate",
          detail: `最近 ${OSCILLATE_WINDOW} 步一直在「${names[0]}」和「${names[1]}」之间来回`,
          tried: tried(osc),
        };
      }
    }

    // 落空：最近 UNMET_LIMIT 个非等待步都被判定没达成
    const acts = decided.filter((r) => r.actType !== "wait" && r.expectMet !== "unknown").slice(-UNMET_LIMIT);
    if (acts.length === UNMET_LIMIT && acts.every((r) => r.expectMet === "no")) {
      return {
        kind: "unmet",
        detail: `连续 ${UNMET_LIMIT} 步操作都没有达到预期`,
        tried: tried(acts),
      };
    }

    // 干等（只算 AI 选的等待；系统跳过加载画面有自己的上限）
    const waits = decided.slice(-WAIT_LIMIT);
    if (waits.length === WAIT_LIMIT && waits.every((r) => r.actType === "wait")) {
      return { kind: "waiting", detail: `已经连续等待 ${WAIT_LIMIT} 步，画面还没有进展`, tried: [] };
    }

    // 没进展：上次进展（或上次自救）之后 AI 已经决策了这么多步
    if (decided.length >= (this.level === 0 ? NO_PROGRESS_LIMIT : NO_PROGRESS_AFTER_RECOVER)) {
      return {
        kind: "noprogress",
        detail: `已经 ${decided.length} 步没有进展（没有新的上报，也没有进入这一步没见过的画面）`,
        tried: tried(decided),
      };
    }
    return null;
  }
}
