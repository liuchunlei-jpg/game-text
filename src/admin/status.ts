/**
 * 管理页面用的状态扫描：每次请求都现读 games/、knowledge/、runs/，不缓存。路径见 paths.ts。
 *
 * 一款游戏上线要有的东西（见 docs/add-game.md），按目标逐项检查：
 * 按 steps.ts 的步骤顺序：人类演示 → 提示 → 训练（界面库/跳转图/经验、路线、回放、步骤标签）→ 验证；线上回归另外列。
 * 训练读 runs/<appId>/<goalId>/train/<时间>/control.json（进程还在不在也看）。
 * 验证以提交的 knowledge/<appId>/<goalId>/verify.json 为准；runs/ 只在本机，有就列出来。
 * 线上回归 = 上线（发布了 verify.json）之后的 play：读 runs/<appId>/<goalId>/play/<时间>/summary.json（以前的 regress/<时间>/ 也读），
 * 只留记录和报告，不写 knowledge/。上线前的 play 只算普通的局。
 * 只读文件，不改任何东西。
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { GAMES_DIR, goalConfig, parseGame, type Game } from "../config.js";
import { gameHintsPath, gameYamlPath, goalKnowledgeDir, knowledgeDir, KNOWLEDGE_DIR, ROOT_DIR, ROUND_PARTS, RUNS_DIR, runsDir } from "../paths.js";
import type { TrainControl } from "../train/control.js";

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
  /** 显示用：sessions/<时间>-verify 或 train/<时间>/verify */
  dir: string;
  path: string;
  at: string;
  /** 验证目录在本机（有报告可以打开） */
  local: boolean;
  done: boolean;
  passed: number;
  total: number;
  alerts: number;
  knowledge: string | null;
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
  knowledge: string | null;
  minutes: number;
  llmCalls: number;
  costUsd: number;
}

/** 一次训练（control.json） */
export interface TrainInfo {
  dir: string;
  path: string;
  at: string;
  /** crashed：control.json 说在跑，但进程没了 */
  state: TrainControl["state"] | "crashed";
  reason: string | null;
  /** 跑到第几轮 / 最多几轮 */
  round: number;
  rounds: number;
  spentUsd: number;
  budget: number;
  /** 每一步最新的状态（最终状态或最近一轮练习的判定） */
  steps: Record<string, string>;
  verify: { passed: number; total: number; done: boolean; alerts: number } | null;
  legacy: boolean;
  hasReport: boolean;
  /** 所有练习局、探索局（以前的训练还有自测局） */
  runs: RunInfo[];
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
  /** 训练，新的在前 */
  trains: TrainInfo[];
  sessions: RunInfo[];
  verifies: VerifyInfo[];
  /** 线上回归，新的在前 */
  regresses: RegressInfo[];
  route: string[] | null;
  replayBuiltAt: string | null;
  hasStatus: boolean;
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
  /** 没有 yaml，只有知识或局 */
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
  knowledge: {
    version: string;
    builtAt: string;
    counts: Record<string, number>;
    goals: string[];
    hasSuggestions: boolean;
    /** 建议改好的文件：suggested.hints.md、suggested.yaml（有哪个列哪个） */
    suggested: string[];
  } | null;
  goals: GoalStatus[];
  stage: { order: number; text: string };
}

/** status.json 的步骤状态（和 train/verify.ts 的 LABEL_TEXT 一致） */
const STEP_LABEL: Record<string, string> = { replayable: "可回放", "needs-ai": "需要 AI", unlearned: "未掌握", learning: "学习中" };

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
  // sessions/<时间>-verify 或 train/<时间>/verify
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
    knowledge: s.knowledge ?? null,
    steps,
  };
}

/** 本机的验证（sessions/*-verify、train/<时间>/verify），加上提交的 verify.json 里那次（本机没有时也列出来）；新的在前 */
async function readVerifies(appId: string, goalId: string, published: Json | null): Promise<VerifyInfo[]> {
  const out: VerifyInfo[] = [];
  const sessionsDir = runsDir(appId, goalId, "sessions");
  const trainRoot = runsDir(appId, goalId, "train");
  const dirs = [
    ...(await listDirs(sessionsDir)).filter((x) => x.endsWith("-verify")).map((d) => join(sessionsDir, d)),
    ...(await listDirs(trainRoot)).map((d) => join(trainRoot, d, "verify")),
  ];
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
        knowledge: s.knowledge ?? null,
        minutes: sum("minutes"),
        llmCalls: sum("llmCalls"),
        costUsd: sum("costUsd"),
      });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

function pidAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** runs/<appId>/<goalId>/train/ 下的训练，新的在前 */
async function readTrains(appId: string, goalId: string): Promise<TrainInfo[]> {
  const root = runsDir(appId, goalId, "train");
  const out: TrainInfo[] = [];
  for (const name of await listDirs(root)) {
    const dir = join(root, name);
    const c: TrainControl | null = await readJson(join(dir, "control.json"));
    const runs: RunInfo[] = [];
    for (const r of (await listDirs(dir)).filter((x) => /^round-\d+$/.test(x))) {
      for (const part of ROUND_PARTS) runs.push(...(await readRuns(join(dir, r, part))));
    }
    const lastJudged = [...(c?.rounds ?? [])].reverse().find((r) => r.steps)?.steps ?? [];
    const steps = Object.fromEntries((c?.final ?? lastJudged).map((j) => [j.id, STEP_LABEL[j.state] ?? j.state]));
    out.push({
      dir: name,
      path: relative(ROOT_DIR, dir),
      at: dirTime(name),
      state: !c ? "failed" : c.state === "running" && !pidAlive(c.pid) ? "crashed" : c.state,
      reason: c ? (c.reason ?? null) : "没有 control.json",
      round: c?.rounds.length ?? 0,
      rounds: c?.params.rounds ?? 0,
      spentUsd: c?.spentUsd ?? 0,
      budget: c?.params.budget ?? 0,
      steps,
      verify: c?.verify ?? null,
      legacy: !!c?.legacy,
      hasReport: existsSync(join(dir, "report.html")),
      runs,
    });
  }
  return out;
}

/** 配置建议里有没有实际内容 */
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
  const kDir = goalKnowledgeDir(appId, goalId);
  const published = await readJson(join(kDir, "verify.json"));
  const [demos, trains, sessions, verifies, regresses] = await Promise.all([
    readRuns(runsDir(appId, goalId, "demos")),
    readTrains(appId, goalId),
    readRuns(runsDir(appId, goalId, "sessions")),
    readVerifies(appId, goalId, published),
    readRegresses(appId, goalId),
  ]);
  // play 的局（上线前的也算）参与"有没有成功过"
  const playRoot = runsDir(appId, goalId, "play");
  for (const name of await listDirs(playRoot)) sessions.push(...(await readRuns(join(playRoot, name))));
  const trainRuns = trains.flatMap((t) => t.runs);
  const route = await readJson(join(kDir, "route.json"));
  const replay = await readJson(join(kDir, "replay.json"));
  const status = await readJson(join(kDir, "status.json"));
  /** 验证列以提交的 verify.json 为准（换一台机器也一样）；没有时用本机最新的 */
  const latestVerify = published?.dir ? verifyInfo(published, published.dir) : (verifies[0] ?? null);
  /** 线上回归：以前的 regress，和发布 verify.json（上线）之后的 play */
  const online = regresses.filter((r) => r.dir.startsWith("regress/") || (published?.dir && latestVerify && r.at > latestVerify.at));
  const multi = config.steps.length > 1;

  const allRuns = [...demos, ...trainRuns, ...sessions];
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
  const train = trains[0];
  const stepCounts = (st: Record<string, string>) => {
    const n = new Map<string, number>();
    for (const v of Object.values(st)) n.set(v, (n.get(v) ?? 0) + 1);
    return [...n].map(([k, c]) => `${k} ${c}`).join("、");
  };
  const trainItem = (): CheckItem => {
    if (!train) return item("train", "训练", "todo", "还没训练");
    if (train.state === "running") return item("train", "训练", "warn", `训练中：第 ${train.round}/${train.rounds} 轮，花费 $${train.spentUsd.toFixed(2)}`);
    if (train.state === "crashed") return item("train", "训练", "warn", `${train.at} 的训练异常退出（第 ${train.round} 轮）`);
    if (train.legacy) return item("train", "训练", "warn", `只有旧的预训练局 ${train.runs.length} 局（成功 ${okCount(train.runs)}），还没正式训练`);
    if (train.state !== "done") return item("train", "训练", "warn", `${train.at} ${train.state === "stopped" ? "已停止" : "出错"}：${train.reason ?? ""}`);
    const settled = Object.values(train.steps).every((v) => v === STEP_LABEL.replayable || v === STEP_LABEL["needs-ai"]);
    return item("train", "训练", settled ? "ok" : "warn", `${train.at}，${train.round} 轮，$${train.spentUsd.toFixed(2)}：${stepCounts(train.steps)}`);
  };
  checklist.push(trainItem());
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
  const labels = Object.fromEntries(Object.entries<Json>(status?.steps ?? {}).map(([id, v]) => [id, STEP_LABEL[v?.state] ?? String(v?.state)]));
  checklist.push(
    !status
      ? item("status", "步骤标签", "todo", "没有（训练生成）")
      : !status.final
        ? item("status", "步骤标签", "warn", `训练中（第 ${status.round ?? "?"} 轮）：${stepCounts(labels)}`)
        : item("status", "步骤标签", Object.values(labels).includes(STEP_LABEL.unlearned) ? "warn" : "ok", stepCounts(labels)),
  );
  if (!latestVerify) checklist.push(item("verify", "验证", "todo", "还没验证"));
  else {
    const stale = manifestVersion && latestVerify.knowledge && latestVerify.knowledge !== manifestVersion;
    const where = published?.dir ? "" : "（只在本机，verify.json 还没生成）";
    const base = `${latestVerify.at}${where}：${latestVerify.passed}/${latestVerify.total} 局通过${latestVerify.alerts ? `，${latestVerify.alerts} 条异常` : ""}`;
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
  // 跑过线上回归就算已上线，状态看最近一次回归；回归异常排在最前，提醒处理
  const reg = online[0];
  const stage =
    train?.state === "running"
      ? { order: 4, text: "训练中" }
      : reg
        ? reg.done && !reg.alerts
          ? { order: 8, text: "线上正常" }
          : { order: 9, text: reg.done ? "线上有异常" : "线上回归失败" }
      : v.state === "ok"
        ? { order: 7, text: "可上线" }
        : latestVerify
          ? { order: 6, text: latestVerify.done ? "待复验" : "验证未通过" }
          : replay
            ? { order: 5, text: "待验证" }
            : trains.length
              ? { order: 3, text: "训练未完成" }
              : { order: 1, text: "待训练" };

  return {
    id: goalId,
    name: g.name,
    hints: goalHints,
    steps,
    demos,
    trains,
    sessions,
    verifies,
    regresses: online,
    route: route?.steps ?? null,
    replayBuiltAt: replay?.builtAt ?? null,
    hasStatus: !!status,
    checklist,
    stage,
  };
}

export async function gameStatus(appId: string): Promise<GameStatus> {
  const file = gameYamlPath(appId);
  const hintsFile = gameHintsPath(appId);
  const kDir = knowledgeDir(appId);
  const manifest = await readJson(join(kDir, "manifest.json"));
  const knowledge = manifest
    ? {
        version: manifest.version,
        builtAt: manifest.builtAt,
        counts: manifest.counts ?? {},
        goals: Object.keys(manifest.goals ?? {}),
        hasSuggestions: await hasSuggestions(kDir),
        suggested: ["suggested.hints.md", "suggested.yaml"].filter((f) => existsSync(join(kDir, f))),
      }
    : null;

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
    knowledge,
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
  const goals = await Promise.all(Object.keys(game.goals).map((id) => goalStatus(appId, game, id, manifest, hintLines, unverifiedHints.length)));
  // 游戏的状态：取走得最远的目标
  const stage = goals.reduce((best, g) => (g.stage.order > best.order ? g.stage : best), { order: 1, text: "待训练" });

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

/** 所有游戏：有 yaml 的，加上只有知识或局、没有 yaml 的 */
export async function listGameIds(): Promise<string[]> {
  const ids = new Set<string>();
  for (const f of await readdir(GAMES_DIR)) if (f.endsWith(".yaml") && !f.startsWith("_")) ids.add(f.slice(0, -5)); // _template.yaml 不是游戏
  for (const d of [...(await listDirs(KNOWLEDGE_DIR)), ...(await listDirs(RUNS_DIR))]) ids.add(d);
  return [...ids].sort();
}

export async function allStatus(): Promise<GameStatus[]> {
  return Promise.all((await listGameIds()).map(gameStatus));
}
