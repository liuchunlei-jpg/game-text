/**
 * 管理页面用的状态扫描：每次请求都现读 games/、autoscripts/、runs/，不缓存。路径见 paths.ts。
 *
 * 一款游戏上线要有的东西（见 docs/auto-onboarding.md），按目标逐项检查：
 * 按 steps.ts 的步骤顺序：人类演示 → 提示 → 自动脚本 → 训练 → 验证；线上回归另外列。
 * 验证以提交的 autoscripts/<appId>/<goalId>/verify.json 为准；runs/ 只在本机，有就列出来。
 * 线上回归 = 上线（发布了 verify.json）之后的 play：读 runs/<appId>/<goalId>/play/<时间>/summary.json（以前的 regress/<时间>/ 也读），
 * 只留记录和报告，不写 autoscripts/。上线前的 play 只算普通的局。
 * 只读文件，不改任何东西。
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { GAMES_DIR, goalConfig, parseGame, type Game } from "../config.js";
import { autoScriptDir, AUTOSCRIPTS_DIR, gameHintsPath, gameYamlPath, goalScriptDir, ROOT_DIR, RUNS_DIR, runsDir } from "../paths.js";

export { ROOT_DIR };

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
  /** 显示用：sessions/<时间>-verify（以前还有 train/<时间>/verify） */
  dir: string;
  path: string;
  at: string;
  /** 验证目录在本机（有报告可以打开） */
  local: boolean;
  done: boolean;
  passed: number;
  total: number;
  alerts: number;
  steps: Record<string, { ok: number; total: number }>;
}

/** 一次线上回归 */
export interface RegressInfo {
  /** regress/<时间> */
  dir: string;
  path: string;
  at: string;
  done: boolean;
  passed: number;
  total: number;
  alerts: number;
  minutes: number;
  llmCalls: number;
  costUsd: number;
}

/** 一次训练（runs/<appId>/<goalId>/train/<时间>/summary.json） */
export interface TrainInfo {
  /** train/<时间> */
  dir: string;
  path: string;
  at: string;
  /** 练好了：连续几局成功且没有调用 AI */
  done: boolean;
  reason: string;
  cleanStreak: number;
  runs: number;
  clean: number;
  rounds: number;
  costUsd: number;
}

export interface StepInfo {
  id: string;
  name: string;
  act: boolean;
  hints: number;
  /** 有成功过的局（任意来源） */
  everOk: boolean;
  verify: { ok: number; total: number } | null;
}

export interface GoalStatus {
  id: string;
  name: string;
  hints: number;
  steps: StepInfo[];
  demos: RunInfo[];
  /** 有没有 autoscripts/<appId>/<goalId>/script.ts */
  hasScript: boolean;
  sessions: RunInfo[];
  verifies: VerifyInfo[];
  /** 线上回归，新的在前 */
  regresses: RegressInfo[];
  /** 训练，新的在前 */
  trains: TrainInfo[];
  checklist: CheckItem[];
  stage: { order: number; text: string };
}

export interface HintSection {
  /** 「通用」「levelup」「tracking / switch-server」 */
  name: string;
  lines: string[];
}

export interface GameStatus {
  appId: string;
  /** 没有 yaml，只有自动脚本或局 */
  orphan: boolean;
  errors: string[];
  url: string | null;
  model: string | null;
  orientation: string | null;
  /** 有没有 games/<appId>.hints.md */
  hasHintsFile: boolean;
  hints: HintSection[];
  hintLines: number;
  /** 写着待确认、待验证之类的提示行 */
  unverifiedHints: string[];
  /** autoscripts/<appId>/ 里的画面模板、引导标识各几张 */
  autoScript: { templates: number; guides: number };
  goals: GoalStatus[];
  stage: { order: number; text: string };
}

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

function verifyInfo(s: Json, path: string): VerifyInfo {
  // sessions/<时间>-verify，以前还有 train/<时间>/verify
  const parts = path.split("/");
  const inTrain = parts.at(-1) === "verify";
  const d = inTrain ? `train/${parts.at(-2)}/verify` : `sessions/${parts.at(-1)}`;
  const steps: VerifyInfo["steps"] = {};
  (s.steps ?? []).forEach((st: Json, i: number) => {
    const runs = (s.runs ?? []).map((r: Json) => r.goalSteps?.[i]);
    steps[st.id] = { ok: runs.filter((x: Json) => x?.ok).length, total: runs.length };
  });
  return {
    dir: d,
    path,
    at: dirTime(inTrain ? parts.at(-2)! : parts.at(-1)!),
    local: existsSync(join(ROOT_DIR, path, "report.html")),
    done: !!s.verdict?.done,
    passed: s.verdict?.passed ?? 0,
    total: s.verdict?.total ?? 0,
    alerts: (s.alerts ?? []).length,
    steps,
  };
}

/** 本机的验证（sessions/*-verify），加上提交的 verify.json 里那次（本机没有时也列出来）；新的在前 */
async function readVerifies(appId: string, goalId: string, published: Json | null): Promise<VerifyInfo[]> {
  const out: VerifyInfo[] = [];
  const sessionsDir = runsDir(appId, goalId, "sessions");
  const dirs = (await listDirs(sessionsDir)).filter((x) => x.endsWith("-verify")).map((d) => join(sessionsDir, d));
  for (const d of dirs) {
    const s = await readJson(join(d, "summary.json"));
    if (s) out.push(verifyInfo(s, relative(ROOT_DIR, d)));
  }
  if (published?.dir && !out.some((v) => v.path === published.dir)) out.push(verifyInfo(published, published.dir));
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** runs/<appId>/<goalId>/play/<时间>/、以前的 regress/<时间>/ 的 summary.json，新的在前 */
async function readRegresses(appId: string, goalId: string): Promise<RegressInfo[]> {
  const out: RegressInfo[] = [];
  for (const kind of ["play", "regress"] as const) {
    const root = runsDir(appId, goalId, kind);
    for (const name of await listDirs(root)) {
      const s = await readJson(join(root, name, "summary.json"));
      if (!s) continue;
      const sum = (k: string) => Math.round((s.runs ?? []).reduce((n: number, r: Json) => n + (r[k] ?? 0), 0) * 100) / 100;
      out.push({
        dir: `${kind}/${name}`,
        path: relative(ROOT_DIR, join(root, name)),
        at: dirTime(name),
        done: !!s.verdict?.done,
        passed: s.verdict?.passed ?? 0,
        total: s.verdict?.total ?? 0,
        alerts: (s.alerts ?? []).length,
        minutes: sum("minutes"),
        llmCalls: sum("llmCalls"),
        costUsd: sum("costUsd"),
      });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** runs/<appId>/<goalId>/train/<时间>/summary.json，新的在前 */
async function readTrains(appId: string, goalId: string): Promise<TrainInfo[]> {
  const root = runsDir(appId, goalId, "train");
  const out: TrainInfo[] = [];
  for (const name of await listDirs(root)) {
    const s = await readJson(join(root, name, "summary.json"));
    if (!s) continue;
    out.push({
      dir: `train/${name}`,
      path: relative(ROOT_DIR, join(root, name)),
      at: dirTime(name),
      done: !!s.verdict?.done,
      reason: s.verdict?.reason ?? "",
      cleanStreak: s.verdict?.cleanStreak ?? 0,
      runs: s.verdict?.runs ?? 0,
      clean: s.verdict?.clean ?? 0,
      rounds: s.verdict?.rounds ?? 0,
      costUsd: s.costUsd ?? 0,
    });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

function item(key: string, name: string, state: State, text: string): CheckItem {
  return { key, name, state, text };
}

async function goalStatus(appId: string, game: Game, goalId: string, gameHintLines: number, unverified: number): Promise<GoalStatus> {
  const config = goalConfig(game, goalId);
  const g = game.goals[goalId];
  const sDir = goalScriptDir(appId, goalId);
  const published = await readJson(join(sDir, "verify.json"));
  const [demos, sessions, verifies, regresses, trains] = await Promise.all([
    readRuns(runsDir(appId, goalId, "demos")),
    readRuns(runsDir(appId, goalId, "sessions")),
    readVerifies(appId, goalId, published),
    readRegresses(appId, goalId),
    readTrains(appId, goalId),
  ]);
  // play 的局（上线前的也算）参与"有没有成功过"
  const playRoot = runsDir(appId, goalId, "play");
  for (const name of await listDirs(playRoot)) sessions.push(...(await readRuns(join(playRoot, name))));
  const hasScript = existsSync(join(sDir, "script.ts"));
  /** 验证列以提交的 verify.json 为准（换一台机器也一样）；没有时用本机最新的 */
  const latestVerify = published?.dir ? verifyInfo(published, published.dir) : (verifies[0] ?? null);
  const latestTrain = trains[0] ?? null;
  /** 线上回归：以前的 regress，和发布 verify.json（上线）之后的 play */
  const online = regresses.filter((r) => r.dir.startsWith("regress/") || (published?.dir && latestVerify && r.at > latestVerify.at));
  const multi = config.steps.length > 1;

  const allRuns = [...demos, ...sessions];
  const steps: StepInfo[] = config.steps.map((st) => ({
    id: st.id,
    name: st.name,
    act: st.act,
    hints: lines(st.hints).length,
    everOk: allRuns.some((r) => (multi ? r.goalSteps[st.id] : r.ok)),
    verify: latestVerify?.steps[st.id] ?? null,
  }));

  const okCount = (rs: RunInfo[]) => rs.filter((r) => r.ok).length;

  const checklist: CheckItem[] = [];
  const goalHints = lines(g.hints).length + steps.reduce((n, s) => n + s.hints, 0);
  checklist.push(
    demos.length
      ? item("demo", "人类演示", okCount(demos) ? "ok" : "warn", `${demos.length} 局，成功 ${okCount(demos)}`)
      : item("demo", "人类演示", "todo", `还没有（npm run g -- demo ${appId} ${goalId}）`),
  );
  checklist.push(
    gameHintLines + goalHints === 0
      ? item("hints", "提示", "todo", `还没写（games/${appId}.hints.md）`)
      : unverified > 0
        ? item("hints", "提示", "warn", `${gameHintLines + goalHints} 条，其中 ${unverified} 条待确认`)
        : goalHints === 0
          ? item("hints", "提示", "warn", `只有游戏通用提示 ${gameHintLines} 条，本目标还没有`)
          : item("hints", "提示", "ok", `游戏 ${gameHintLines} 条，目标/步骤 ${goalHints} 条`),
  );
  checklist.push(
    hasScript
      ? item("script", "自动脚本", "ok", `autoscripts/${appId}/${goalId}/script.ts`)
      : item("script", "自动脚本", "todo", "还没写（没有的步骤全程问 AI）"),
  );
  checklist.push(
    !latestTrain
      ? item("train", "训练", "todo", `还没训练（npm run g -- train ${appId} ${goalId}）`)
      : latestTrain.done
        ? item("train", "训练", "ok", `${latestTrain.at}：连续 ${latestTrain.cleanStreak} 局成功且不用 AI（${latestTrain.rounds} 轮，$${latestTrain.costUsd}）`)
        : item("train", "训练", "warn", `${latestTrain.at}：还没练好——连续 ${latestTrain.cleanStreak} 局干净、共 ${latestTrain.rounds} 轮（$${latestTrain.costUsd}）`),
  );
  if (!latestVerify) checklist.push(item("verify", "验证", "todo", "还没验证"));
  else {
    const where = published?.dir ? "" : "（只在本机，verify.json 还没生成）";
    const base = `${latestVerify.at}${where}：${latestVerify.passed}/${latestVerify.total} 局通过${latestVerify.alerts ? `，${latestVerify.alerts} 条异常` : ""}`;
    checklist.push(
      !latestVerify.done
        ? item("verify", "验证", "warn", `${base}，未通过`)
        : latestVerify.total < 3 || latestVerify.alerts
          ? item("verify", "验证", "warn", `${base}，上线要求 3/3 且无异常`)
          : item("verify", "验证", "ok", base),
    );
  }

  const v = checklist.find((c) => c.key === "verify")!;
  // 跑过线上回归就算已上线，状态看最近一次回归；回归异常排在最前，提醒处理
  const reg = online[0];
  const stage =
    reg
        ? reg.done && !reg.alerts
          ? { order: 8, text: "线上正常" }
          : { order: 9, text: reg.done ? "线上有异常" : "线上回归失败" }
      : v.state === "ok"
        ? { order: 7, text: "可上线" }
        : latestVerify
          ? { order: 6, text: latestVerify.done ? "待复验" : "验证未通过" }
          : hasScript
            ? latestTrain && !latestTrain.done
              ? { order: 4, text: "训练中" }
              : { order: 5, text: "待验证" }
            : demos.length
              ? { order: 3, text: "待写脚本" }
              : { order: 1, text: "待演示" };

  return {
    id: goalId,
    name: g.name,
    hints: goalHints,
    steps,
    demos,
    hasScript,
    sessions,
    verifies,
    regresses: online,
    trains,
    checklist,
    stage,
  };
}

export async function gameStatus(appId: string): Promise<GameStatus> {
  const file = gameYamlPath(appId);
  const hintsFile = gameHintsPath(appId);
  const pngs = async (dir: string) => (await readdir(join(autoScriptDir(appId), dir)).catch(() => [] as string[])).filter((f) => f.endsWith(".png")).length;
  const autoScript = { templates: await pngs("templates"), guides: await pngs("guides") };

  const base: GameStatus = {
    appId,
    orphan: !existsSync(file),
    errors: [],
    url: null,
    model: null,
    orientation: null,
    hasHintsFile: existsSync(hintsFile),
    hints: [],
    hintLines: 0,
    unverifiedHints: [],
    autoScript,
    goals: [],
    stage: { order: 0, text: "没有配置" },
  };
  if (base.orphan) return base;

  const hintsText = base.hasHintsFile ? await readFile(hintsFile, "utf8") : null;
  const { game, errors } = parseGame(await readFile(file, "utf8"), `games/${appId}.yaml`, hintsText);
  if (!game) return { ...base, errors, stage: { order: 0, text: "配置有误" } };

  const sections: HintSection[] = [];
  if (game.hints) sections.push({ name: "通用", lines: lines(game.hints) });
  for (const [goalId, g] of Object.entries(game.goals)) {
    if (g.hints) sections.push({ name: goalId, lines: lines(g.hints) });
    for (const st of g.steps ?? []) if (st.hints) sections.push({ name: `${goalId} / ${st.id}`, lines: lines(st.hints) });
  }
  const unverifiedHints = sections.flatMap((x) => x.lines).filter((l) => UNVERIFIED.test(l));
  const hintLines = lines(game.hints).length;
  const goals = await Promise.all(Object.keys(game.goals).map((id) => goalStatus(appId, game, id, hintLines, unverifiedHints.length)));
  // 游戏的状态：取走得最远的目标
  const stage = goals.reduce((best, g) => (g.stage.order > best.order ? g.stage : best), { order: 1, text: "待演示" });

  return {
    ...base,
    url: game.url,
    model: `${game.model.backend} · ${game.model.name}`,
    orientation: game.browser.orientation === "landscape" ? "横屏" : "竖屏",
    hints: sections,
    hintLines,
    unverifiedHints,
    goals,
    stage,
  };
}

/** 所有游戏：有 yaml 的，加上只有自动脚本或局、没有 yaml 的 */
export async function listGameIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const f of await readdir(GAMES_DIR)) if (f.endsWith(".yaml") && !f.startsWith("_")) ids.add(f.slice(0, -5)); // _template.yaml 不是游戏
  for (const d of [...(await listDirs(AUTOSCRIPTS_DIR)), ...(await listDirs(RUNS_DIR))]) ids.add(d);
  return [...ids].sort();
}

export async function allStatus(): Promise<GameStatus[]> {
  return Promise.all((await listGameIds()).map(gameStatus));
}
