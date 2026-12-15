/**
 * 本局记忆：这一局走过的每一步、AI 定的子目标、平台上报得到的状态、每 25 步一段的阶段总结。
 * 阶段总结由程序生成（不额外调用 AI）。
 */
import { hamming } from "../hash.js";
import type { Report } from "../signals.js";

/**
 * 画面指纹（dHash，256 位）和这一步见过的每一帧都差超过这么多位，才算新画面（算"有进展"）。
 * 2026-12-15 用 8 款基准游戏的基线局离线回放定的（temp/replay-progress.mts）：
 * 战斗、待机动画会让同一个画面的指纹差 30～40 位，32 位会把它们当成新画面；40 位时打转的局都能抓到，hotd、arifure 基本不误报。
 */
export const NOVEL_FRAME_BITS = 40;

export type ExpectMet = "yes" | "no" | "unknown";

export interface StepRecord {
  step: number;
  /** 系统自己做的步（卡住自救、照引导标识点、按自动脚本执行），没有调用 AI */
  auto?: "recover" | "guide" | "script";
  /** 界面名（AI 起的；脚本的步是规则名） */
  screen: string;
  screenType: string;
  /** 动作类型和截图坐标（自救的动作也记，坐标为 null） */
  actType: string;
  x: number | null;
  y: number | null;
  /** 一行描述（截图坐标），比如 click(110,1270) 仲間 */
  action: string;
  target: string;
  expect: string;
  result: string;
  /** 和上一帧比画面变化 ≥ 30%（真的换了画面） */
  bigChange: boolean;
  /** 下一步 AI 判断的"这一步的预期是否达成" */
  expectMet: ExpectMet;
  /** 这一步期间到达的上报类型 */
  events: string[];
  /** 自救、拦截等系统备注 */
  note?: string;
}

/** 每多少步生成一段阶段总结 */
export const EPISODE_STEPS = 25;
const MAX_SUBGOALS = 5;

export class RunMemory {
  records: StepRecord[] = [];
  subgoals: { key: string | null; text: string }[] = [];
  episodes: string[] = [];
  level: number | null = null;
  gold: string | null = null;
  diamond: string | null = null;
  reportTypes: string[] = [];
  /** 本局见过的界面规范名 */
  seenScreens = new Set<string>();
  /** 目标里当前这一步见过的画面指纹 */
  private stepHashes: string[] = [];
  /** 目标里当前这一步 AI 到过的界面：指纹相近的算同一个，名字用第一次起的 */
  private stepScreens: { hash: string; name: string }[] = [];

  /** targetLevel：成功条件里的等级（没有等级条件时为 null） */
  constructor(public targetLevel: number | null) {}

  /** 换新号：等级、货币从头算 */
  newAccount(): void {
    this.level = null;
    this.gold = null;
    this.diamond = null;
  }

  /** 换到目标里的下一步：见过的画面从头算 */
  newGoalStep(): void {
    this.stepHashes = [];
    this.stepScreens = [];
  }

  /** 记下 AI 在这一帧起的界面名（指纹和已记的都不像才记） */
  noteScreen(hash: string, name: string): void {
    if (this.stepScreens.every((s) => hamming(s.hash, hash) > NOVEL_FRAME_BITS)) this.stepScreens.push({ hash, name });
  }

  /** 这一步到过的界面名（按指纹去重） */
  visitedScreens(): string[] {
    return [...new Set(this.stepScreens.map((s) => s.name))];
  }

  /** 记下一帧的指纹；和这一步见过的所有帧都差超过 NOVEL_FRAME_BITS 位时返回 true（新画面，算"有进展"） */
  seeFrame(hash: string): boolean {
    const novel = this.stepHashes.every((h) => hamming(h, hash) > NOVEL_FRAME_BITS);
    this.stepHashes.push(hash);
    return novel;
  }

  /** 新的上报到达；返回 true 表示是本局第一次出现的上报类型或等级提升（算"有进展"） */
  observeReport(r: Report): boolean {
    let progress = false;
    if (!this.reportTypes.includes(r.type)) {
      this.reportTypes.push(r.type);
      progress = true;
    }
    if (r.level !== null && (this.level === null || r.level > this.level)) {
      this.level = r.level;
      progress = true;
    }
    if (r.gold !== null) this.gold = r.gold;
    if (r.diamond !== null) this.diamond = r.diamond;
    return progress;
  }

  add(rec: StepRecord): void {
    this.records.push(rec);
    this.seenScreens.add(rec.screen);
    if (this.records.length % EPISODE_STEPS === 0) {
      this.episodes.push(this.summarize(this.records.slice(-EPISODE_STEPS)));
    }
  }

  /** 最近一条 AI 决策的步（不算系统自动步） */
  lastDecided(): StepRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i--) if (!this.records[i].auto) return this.records[i];
    return undefined;
  }

  /** AI 在这一步对上一步预期的判断，记回上一步 */
  setPrevExpect(v: ExpectMet): StepRecord | undefined {
    const prev = this.lastDecided();
    if (prev) prev.expectMet = v;
    return prev;
  }

  addSubgoal(key: string | null, text: string): void {
    const same = key !== null ? this.subgoals.find((s) => s.key === key) : undefined;
    if (same) same.text = text;
    else this.subgoals.push({ key, text });
    if (this.subgoals.length > MAX_SUBGOALS) this.subgoals.shift();
  }

  /** [状态] 段：上报得到的数值、出现过的上报、子目标 */
  stateLines(): string[] {
    const lines = [
      `等级 ${this.level ?? "未知"}${this.targetLevel !== null ? `（目标 ${this.targetLevel} 级）` : ""}` +
        (this.gold !== null ? `｜金币 ${this.gold}` : "") +
        (this.diamond !== null ? `｜钻石 ${this.diamond}` : "") +
        "。这些数值来自平台上报，画面上不一定看得到，不用去找。",
    ];
    if (this.reportTypes.length) lines.push(`本局已出现的平台上报：${this.reportTypes.join("、")}`);
    if (this.subgoals.length) lines.push(`你定的子目标：${this.subgoals.map((s) => s.text).join("；")}`);
    return lines;
  }

  /** 最近 n 步，每步一行 */
  recentLines(n = 10): string[] {
    const lines: string[] = [];
    let i = this.records.length - 1;
    while (i >= 0 && lines.length < n) {
      const r = this.records[i];
      const met = r.expectMet === "yes" ? "｜你判断：预期达成" : r.expectMet === "no" ? "｜你判断：预期没达成" : "";
      const ev = r.events.length ? `｜上报：${r.events.join("、")}` : "";
      lines.push(
        r.auto === "recover"
          ? `#${r.step} 系统自救：${r.action} | 结果：${r.result}`
          : r.auto === "script"
            ? `#${r.step} ${r.screen} | 系统按自动脚本：${r.action} | 结果：${r.result}${ev}`
            : r.auto === "guide"
              ? `#${r.step} 系统照着引导标识点：${r.action} | 结果：${r.result}${ev}`
            : `#${r.step} ${r.screen} | ${r.action} | 预期：${r.expect} | 结果：${r.result}${met}${ev}`,
      );
      i--;
    }
    return lines.reverse();
  }

  /** 一段步数的确定性总结：经过的界面、上报、预期达成率、自救次数 */
  summarize(recs: StepRecord[]): string {
    const path: string[] = [];
    for (const r of recs) if (path[path.length - 1] !== r.screen) path.push(r.screen);
    const shownPath = path.length > 12 ? [...path.slice(0, 5), "…", ...path.slice(-6)] : path;
    const events = recs.flatMap((r) => r.events);
    const judged = recs.filter((r) => !r.auto && r.expectMet !== "unknown");
    const met = judged.filter((r) => r.expectMet === "yes").length;
    const recovers = recs.filter((r) => r.auto === "recover").length;
    const notes = recs.filter((r) => r.note).map((r) => r.note);
    return (
      `第 ${recs[0].step}～${recs[recs.length - 1].step} 步：经过 ${shownPath.join(" → ")}` +
      (events.length ? `；上报 ${[...new Set(events)].join("、")}` : "；没有新上报") +
      (judged.length ? `；预期达成 ${met}/${judged.length}` : "") +
      (recovers ? `；系统自救 ${recovers} 次` : "") +
      (notes.length ? `；${[...new Set(notes)].slice(0, 3).join("；")}` : "")
    );
  }

  toJSON() {
    return {
      level: this.level,
      gold: this.gold,
      diamond: this.diamond,
      reportTypes: this.reportTypes,
      subgoals: this.subgoals,
      episodes: this.episodes,
      screens: [...this.seenScreens],
      records: this.records,
    };
  }
}
