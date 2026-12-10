/**
 * 管理页面用的状态扫描：每次请求都现读 games/、knowledge/、sessions/，不缓存。
 *
 * 一款游戏上线要有的东西（见 docs/add-game.md），按目标逐项检查：
 * 配置 → 提示 → 人类演示 → 自我探索 → 界面库/跳转图/经验 → 路线 → 回放 → 步骤标签 → 验证。
 * 只读文件，不改任何东西。
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { GAMES_DIR, goalConfig, parseGame, type Game } from "../config.js";

export const ROOT_DIR = resolve(import.meta.dirname, "..", "..");
const KNOWLEDGE_DIR = join(ROOT_DIR, "knowledge");
const SESSIONS_DIR = join(ROOT_DIR, "sessions");

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 跨版本格式不完全一致，按可选字段读 */
type Json = any;

/** ok：已具备；warn：有但要注意；todo：还没有；na：不适用 */
export type State = "ok" | "warn" | "todo" | "na";

export interface CheckItem {
  key: string;
  name: string;
  state: State;
  text: string;
}

export interface RunInfo {
  dir: string;
  /** 相对仓库根目录，用来拼 /files/ 链接 */
  path: string;
  at: string;
  /** 没有 run.json：中途被停或进程退出 */
  interrupted: boolean;
  ok: boolean;
  stopReason: string;
  steps: number;
  llmCalls: number;
  minutes: number;
  costUsd: number;
  /** 每一步过没过（分步目标） */
  goalSteps: Record<string, boolean>;
  hasReport: boolean;
}

export interface VerifyInfo {
  dir: string;
  path: string;
  at: string;
  done: boolean;
  passed: number;
  total: number;
  alerts: number;
  knowledge: string | null;
  steps: Record<string, { ok: number; total: number }>;
}

export interface StepInfo {
  id: string;
  name: string;
  act: boolean;
  hints: number;
  /** 有成功过的局（任意来源） */
  everOk: boolean;
  /** 回放脚本里这一步的固定步数、画面规则数；null 表示没有这一段 */
  replay: { steps: number; rules: number } | null;
  label: string | null;
  verify: { ok: number; total: number } | null;
}

export interface GoalStatus {
  id: string;
  name: string;
  hints: number;
  steps: StepInfo[];
  demos: RunInfo[];
  pretrain: RunInfo[];
  sessions: RunInfo[];
  verifies: VerifyInfo[];
  route: string[] | null;
  replayBuiltAt: string | null;
  hasStatus: boolean;
  checklist: CheckItem[];
  stage: { order: number; text: string };
}

export interface GameStatus {
  appId: string;
  /** 没有 yaml，只有知识或局 */
  orphan: boolean;
  errors: string[];
  url: string | null;
  model: string | null;
  orientation: string | null;
  hints: string;
  hintLines: number;
  /** 写着待确认、待验证之类的提示行 */
  unverifiedHints: string[];
  knowledge: {
    version: string;
    builtAt: string;
    counts: Record<string, number>;
    goals: string[];
    hasSuggestions: boolean;
  } | null;
  goals: GoalStatus[];
  stage: { order: number; text: string };
}

/** status.json 的步骤标签（和 verify.ts 一致） */
const STEP_LABEL: Record<string, string> = { replayable: "可回放", "needs-ai": "需要 AI", unlearned: "未掌握" };

const UNVERIFIED =/待确认|待验证|待实测|待补|还没验证|还没实测|未确认|未验证/;

async function readJson(path: string): Promise<Json | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** 目录名 20261209-163816-run → 2026-12-09 16:38 */
function dirTime(name: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(name);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : name;
}

const lines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

async function readRun(dir: string): Promise<RunInfo> {
  const r = await readJson(join(dir, "run.json"));
  const name = dir.split("/").pop()!;
  const goalSteps: Record<string, boolean> = {};
  for (const s of r?.goalSteps ?? []) goalSteps[s.id] = !!s.ok;
  const stepsOk = Object.values(goalSteps);
  const ok = r ? (stepsOk.length ? stepsOk.every(Boolean) : String(r.stopReason ?? "").startsWith("成功")) : false;
  return {
    dir: name,
    path: relative(ROOT_DIR, dir),
    at: dirTime(name),
    interrupted: !r,
    ok,
    stopReason: r?.stopReason ?? "中途停止（没有 run.json）",
    steps: r?.steps ?? 0,
    llmCalls: r?.llmCalls ?? 0,
    minutes: r?.minutes ?? 0,
    costUsd: r?.costUsd ?? 0,
    goalSteps,
    hasReport: existsSync(join(dir, "report.html")),
  };
}

async function readRuns(dir: string): Promise<RunInfo[]> {
  return Promise.all((await listDirs(dir)).filter((d) => d.endsWith("-run")).map((d) => readRun(join(dir, d))));
}

async function readVerifies(dir: string): Promise<VerifyInfo[]> {
  const out: VerifyInfo[] = [];
  for (const d of (await listDirs(dir)).filter((x) => x.endsWith("-verify"))) {
    const s = await readJson(join(dir, d, "summary.json"));
    if (!s) continue;
    const steps: VerifyInfo["steps"] = {};
    (s.steps ?? []).forEach((st: Json, i: number) => {
      const runs = (s.runs ?? []).map((r: Json) => r.goalSteps?.[i]);
      steps[st.id] = { ok: runs.filter((x: Json) => x?.ok).length, total: runs.length };
    });
    out.push({
      dir: d,
      path: relative(ROOT_DIR, join(dir, d)),
      at: dirTime(d),
      done: !!s.verdict?.done,
      passed: s.verdict?.passed ?? 0,
      total: s.verdict?.total ?? 0,
      alerts: (s.alerts ?? []).length,
      knowledge: s.knowledge ?? null,
      steps,
    });
  }
  return out;
}

/** 预训练的 yaml 建议里有没有实际内容 */
async function hasSuggestions(dir: string): Promise<boolean> {
  try {
    const md = await readFile(join(dir, "suggestions.md"), "utf8");
    return !md.includes("没有提出修改建议");
  } catch {
    return false;
  }
}

function item(key: string, name: string, state: State, text: string): CheckItem {
  return { key, name, state, text };
}

async function goalStatus(appId: string, game: Game, goalId: string, manifest: Json | null, gameHintLines: number, unverified: number): Promise<GoalStatus> {
  const config = goalConfig(game, goalId);
  const g = game.goals[goalId];
  const kDir = join(KNOWLEDGE_DIR, appId, goalId);
  const sDir = join(SESSIONS_DIR, appId, goalId);
  const [demos, pretrain, sessions, verifies] = await Promise.all([
    readRuns(join(kDir, "demos")),
    readRuns(join(kDir, "runs")),
    readRuns(sDir),
    readVerifies(sDir),
  ]);
  const route = await readJson(join(kDir, "route.json"));
  const replay = await readJson(join(kDir, "replay.json"));
  const status = await readJson(join(kDir, "status.json"));
  const latestVerify = verifies[0] ?? null;
  const multi = config.steps.length > 1;

  const allRuns = [...demos, ...pretrain, ...sessions];
  const steps: StepInfo[] = config.steps.map((st) => {
    const seg = (replay?.segments ?? []).find((s: Json) => s.goalStep === st.id);
    const everOk = allRuns.some((r) => (multi ? r.goalSteps[st.id] : r.ok));
    const state: string | undefined = status?.steps?.[st.id]?.state;
    const label = state ? (STEP_LABEL[state] ?? state) : null;
    return {
      id: st.id,
      name: st.name,
      act: st.act,
      hints: lines(st.hints).length,
      everOk,
      replay: seg ? { steps: (seg.steps ?? []).length, rules: (seg.rules ?? []).length } : null,
      label,
      verify: latestVerify?.steps[st.id] ?? null,
    };
  });

  const okCount = (rs: RunInfo[]) => rs.filter((r) => r.ok).length;
  const actSteps = steps.filter((s) => s.act);
  const missingReplay = actSteps.filter((s) => !s.replay);
  const manifestVersion: string | null = manifest?.version ?? null;
  const inManifest = !!manifest?.goals?.[goalId];

  const checklist: CheckItem[] = [];
  const goalHints = lines(g.hints).length + steps.reduce((n, s) => n + s.hints, 0);
  checklist.push(
    gameHintLines + goalHints === 0
      ? item("hints", "提示", "todo", "没有写 hints")
      : unverified > 0
        ? item("hints", "提示", "warn", `${gameHintLines + goalHints} 条，其中 ${unverified} 条待确认`)
        : item("hints", "提示", "ok", `游戏 ${gameHintLines} 条${goalHints ? `，目标/步骤 ${goalHints} 条` : ""}`),
  );
  checklist.push(
    demos.length
      ? item("demo", "人类演示", okCount(demos) ? "ok" : "warn", `${demos.length} 局，成功 ${okCount(demos)}`)
      : item("demo", "人类演示", "todo", "还没有（录制工具待实现）"),
  );
  checklist.push(
    pretrain.length
      ? item("explore", "自我探索", okCount(pretrain) ? "ok" : "warn", `预训练 ${pretrain.length} 局，成功 ${okCount(pretrain)}`)
      : sessions.length
        ? item("explore", "自我探索", "warn", `只有摸底局 ${sessions.length} 局（成功 ${okCount(sessions)}），还没预训练`)
        : item("explore", "自我探索", "todo", "还没跑过"),
  );
  checklist.push(
    inManifest
      ? item("memory", "界面库/跳转图/经验", "ok", `版本 ${manifestVersion}`)
      : manifest
        ? item("memory", "界面库/跳转图/经验", "warn", "游戏有知识，但这个目标没有参与生成")
        : item("memory", "界面库/跳转图/经验", "todo", "还没生成"),
  );
  checklist.push(route ? item("route", "通关路线", "ok", `${(route.steps ?? []).length} 段`) : item("route", "通关路线", "todo", "没有 route.json"));
  checklist.push(
    !replay
      ? item("replay", "回放脚本", "todo", "没有 replay.json")
      : missingReplay.length
        ? item("replay", "回放脚本", "warn", `缺 ${missingReplay.length} 步：${missingReplay.map((s) => s.name).join("、")}`)
        : item("replay", "回放脚本", "ok", `${steps.reduce((n, s) => n + (s.replay?.steps ?? 0), 0)} 步，${steps.reduce((n, s) => n + (s.replay?.rules ?? 0), 0)} 条画面规则`),
  );
  checklist.push(status ? item("status", "步骤标签", "ok", "有 status.json") : item("status", "步骤标签", "todo", "没有（预训练还没实现这一项）"));
  if (!latestVerify) checklist.push(item("verify", "验证", "todo", "还没验证"));
  else {
    const stale = manifestVersion && latestVerify.knowledge && latestVerify.knowledge !== manifestVersion;
    const base = `${latestVerify.at}：${latestVerify.passed}/${latestVerify.total} 局通过${latestVerify.alerts ? `，${latestVerify.alerts} 条异常` : ""}`;
    checklist.push(
      !latestVerify.done
        ? item("verify", "验证", "warn", `${base}，未通过`)
        : stale
          ? item("verify", "验证", "warn", `${base}，但知识已更新，需要重新验证`)
          : latestVerify.total < 3 || latestVerify.alerts
            ? item("verify", "验证", "warn", `${base}，上线要求 3/3 且无异常`)
            : item("verify", "验证", "ok", base),
    );
  }

  const v = checklist.find((c) => c.key === "verify")!;
  const stage =
    v.state === "ok"
      ? { order: 6, text: "可上线" }
      : latestVerify
        ? { order: 5, text: latestVerify.done ? "待复验" : "验证未通过" }
        : replay
          ? { order: 4, text: "待验证" }
          : okCount(pretrain) || okCount(sessions) || okCount(demos)
            ? { order: 3, text: "待预训练" }
            : allRuns.length
              ? { order: 2, text: "摸底中" }
              : { order: 1, text: "待摸底" };

  return {
    id: goalId,
    name: g.name,
    hints: goalHints,
    steps,
    demos,
    pretrain,
    sessions,
    verifies,
    route: route?.steps ?? null,
    replayBuiltAt: replay?.builtAt ?? null,
    hasStatus: !!status,
    checklist,
    stage,
  };
}

export async function gameStatus(appId: string): Promise<GameStatus> {
  const file = join(GAMES_DIR, `${appId}.yaml`);
  const kDir = join(KNOWLEDGE_DIR, appId);
  const manifest = await readJson(join(kDir, "manifest.json"));
  const knowledge = manifest
    ? {
        version: manifest.version,
        builtAt: manifest.builtAt,
        counts: manifest.counts ?? {},
        goals: Object.keys(manifest.goals ?? {}),
        hasSuggestions: await hasSuggestions(kDir),
      }
    : null;

  const base: GameStatus = {
    appId,
    orphan: !existsSync(file),
    errors: [],
    url: null,
    model: null,
    orientation: null,
    hints: "",
    hintLines: 0,
    unverifiedHints: [],
    knowledge,
    goals: [],
    stage: { order: 0, text: "没有配置" },
  };
  if (base.orphan) return base;

  const { game, errors } = parseGame(await readFile(file, "utf8"), `games/${appId}.yaml`);
  if (!game) return { ...base, errors, stage: { order: 0, text: "配置有误" } };

  const allHints = [game.hints, ...Object.values(game.goals).flatMap((g) => [g.hints, ...(g.steps ?? []).map((s) => s.hints)])];
  const unverifiedHints = allHints.flatMap(lines).filter((l) => UNVERIFIED.test(l));
  const hintLines = lines(game.hints).length;
  const goals = await Promise.all(Object.keys(game.goals).map((id) => goalStatus(appId, game, id, manifest, hintLines, unverifiedHints.length)));
  // 游戏的阶段：取走得最远的目标
  const stage = goals.reduce((best, g) => (g.stage.order > best.order ? g.stage : best), { order: 1, text: "待摸底" });

  return {
    ...base,
    url: game.url,
    model: `${game.model.backend} · ${game.model.name}`,
    orientation: game.browser.orientation === "landscape" ? "横屏" : "竖屏",
    hints: game.hints,
    hintLines,
    unverifiedHints,
    goals,
    stage,
  };
}

/** 所有游戏：有 yaml 的，加上只有知识或局、没有 yaml 的 */
export async function listGameIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const f of await readdir(GAMES_DIR)) if (f.endsWith(".yaml")) ids.add(f.slice(0, -5));
  for (const d of [...(await listDirs(KNOWLEDGE_DIR)), ...(await listDirs(SESSIONS_DIR))]) ids.add(d);
  return [...ids].sort();
}

export async function allStatus(): Promise<GameStatus[]> {
  return Promise.all((await listGameIds()).map(gameStatus));
}
