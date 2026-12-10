/**
 * 游戏接入管理页面：本地常驻服务，只监听 127.0.0.1。
 *
 * 用法：npm run admin [-- --port 4123]，然后打开 http://127.0.0.1:4123
 *
 * - 每款游戏走到哪个阶段、已经有哪些东西（每次请求现读 games/、knowledge/、runs/）
 * - 在页面上启动摸底、正式跑一局、训练、重新生成知识、验证、检查配置，看实时日志，可以停止
 * - 编辑游戏的 yaml、提示 hints.md（保存前两个文件一起校验，有错不写入）、新增游戏
 * - 打开 runs/、knowledge/ 下的报告和截图
 *
 * 任务只能是下面 KINDS 里固定的几种命令，appId、goalId 必须是已有配置里的。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { parseDocument } from "yaml";
import { loadGame, parseGame } from "../config.js";
import { gameHintsPath, gameYamlPath, ROOT_DIR } from "../paths.js";
import { allStatus, gameStatus } from "./status.js";

const TSX = join(ROOT_DIR, "node_modules", ".bin", "tsx");
const PAGE = join(import.meta.dirname, "page.html");
const MAX_LOG_LINES = 5000;

// ───────────────────────────── 任务 ─────────────────────────────

interface KindDef {
  name: string;
  /** 需要 goalId */
  goal: boolean;
  args: (appId: string, goalId: string) => string[];
}

const KINDS: Record<string, KindDef> = {
  probe: { name: "AI 摸底", goal: true, args: (a, g) => ["src/main.ts", a, g, "--no-replay"] },
  run: { name: "正式跑一局", goal: true, args: (a, g) => ["src/main.ts", a, g] },
  train: { name: "训练（探索 → 提炼 → 自测，最多 3 轮，预算 $30，最后验证 3 局）", goal: true, args: (a, g) => ["src/train/control.ts", a, g] },
  rebuild: { name: "重新生成知识（不跑局）", goal: false, args: (a) => ["src/build-knowledge.ts", a] },
  verify: { name: "验证 3 局", goal: true, args: (a, g) => ["src/train/verify.ts", a, g, "--runs", "3"] },
  check: { name: "检查所有配置", goal: false, args: () => ["src/check-games.ts"] },
};

interface Task {
  id: number;
  kind: string;
  name: string;
  appId: string;
  goalId: string;
  command: string;
  startedAt: string;
  endedAt: string | null;
  /** null：还在跑 */
  exitCode: number | null;
  stopping: boolean;
  log: string[];
  /** 日志被截掉的行数（只保留最后 MAX_LOG_LINES 行） */
  dropped: number;
  proc: ChildProcess | null;
}

const tasks: Task[] = [];
let nextId = 1;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

function pushLog(t: Task, chunk: string, partial: { s: string }) {
  const text = (partial.s + chunk).replace(ANSI, "").replace(/\r(?!\n)/g, "\n");
  const parts = text.split("\n");
  partial.s = parts.pop() ?? "";
  t.log.push(...parts);
  if (t.log.length > MAX_LOG_LINES) {
    const n = t.log.length - MAX_LOG_LINES;
    t.log.splice(0, n);
    t.dropped += n;
  }
}

function startTask(kind: string, appId: string, goalId: string): Task {
  const def = KINDS[kind];
  const args = def.args(appId, goalId);
  const t: Task = {
    id: nextId++,
    kind,
    name: def.name,
    appId,
    goalId: def.goal ? goalId : "",
    command: `tsx ${args.join(" ")}`,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    stopping: false,
    log: [],
    dropped: 0,
    proc: null,
  };
  // 单独的进程组：停止时把 SIGINT 发给整组（verify / build-knowledge 的子进程也收到，照常收尾）
  const proc = spawn(TSX, args, { cwd: ROOT_DIR, detached: true, env: { ...process.env, FORCE_COLOR: "0" } });
  t.proc = proc;
  const out = { s: "" };
  const err = { s: "" };
  proc.stdout.setEncoding("utf8").on("data", (c: string) => pushLog(t, c, out));
  proc.stderr.setEncoding("utf8").on("data", (c: string) => pushLog(t, c, err));
  const finish = (code: number | null, extra?: string) => {
    if (t.endedAt) return;
    for (const p of [out, err]) if (p.s) t.log.push(p.s);
    if (extra) t.log.push(extra);
    t.exitCode = code ?? -1;
    t.endedAt = new Date().toISOString();
    t.proc = null;
  };
  proc.on("error", (e) => finish(-1, `启动失败：${e.message}`));
  proc.on("close", (code, signal) => finish(code, signal ? `（进程被 ${signal} 结束）` : undefined));
  tasks.unshift(t);
  return t;
}

function stopTask(t: Task, force: boolean) {
  if (!t.proc?.pid) return;
  t.stopping = true;
  try {
    process.kill(-t.proc.pid, force ? "SIGKILL" : "SIGINT");
  } catch {
    t.proc.kill(force ? "SIGKILL" : "SIGINT");
  }
}

const taskView = ({ proc: _, log, ...rest }: Task) => ({ ...rest, running: rest.exitCode === null, lines: log.length + rest.dropped });

// ───────────────────────────── yaml ─────────────────────────────

const APP_ID = /^[a-z0-9][a-z0-9_-]*$/;
const yamlPath = gameYamlPath;
const hintsPath = gameHintsPath;
const readOr = async (path: string) => (existsSync(path) ? await readFile(path, "utf8") : null);

/** 新游戏的 hints.md */
const newHintsMd = (appId: string) =>
  `# ${appId} 的提示\n\n` +
  `只有「- 」开头的行交给 AI；其他文字只给人看。小节：「## 通用」所有目标都用，「## goalId」只对这个目标，「## goalId / stepId」只对这一步。\n\n` +
  `## 通用\n\n还没写：人示范一局后补（docs/add-game.md 第 5 步）。\n`;

/** 新游戏的 yaml：目标从另一款游戏整段复制（保留注释），其他用最小配置 */
async function newGameYaml(appId: string, from: string | null): Promise<string> {
  const doc = parseDocument(
    `# yaml-language-server: $schema=./schema.json\n` +
      `appId: ${appId}\n` +
      `url: https://h5.stg.g123.jp/game/${appId}\n\n` +
      `browser:\n  # 截图放大 2 倍：引导手指、小字在 1 倍时看不清\n  scale: 2\n\n` +
      `safety:\n  blockKeywords: [購入, 課金, チャージ, ¥, 円, ショップ]\n\n` +
      `goals:\n  levelup:\n    name: 升级\n    text: |\n      尽量推进主线剧情和新手引导，把角色升到 2 级。\n    success:\n      levelGte: 2\n`,
  );
  if (from) {
    const src = parseDocument(await readFile(yamlPath(from), "utf8"));
    const goals = src.get("goals", true);
    if (goals) doc.set("goals", goals);
  }
  return doc.toString({ lineWidth: 0 });
}

// ───────────────────────────── HTTP ─────────────────────────────

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".md": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function serveFile(res: ServerResponse, rel: string) {
  // 只开放 runs/ 和 knowledge/ 下的文件
  const path = normalize(join(ROOT_DIR, rel));
  const ok = ["runs", "knowledge"].some((d) => path.startsWith(join(ROOT_DIR, d) + sep));
  if (!ok || !existsSync(path)) return send(res, 404, { error: "没有这个文件" });
  res.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream", "Cache-Control": "no-store" });
  res.end(await readFile(path));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  const m = req.method ?? "GET";

  if (m === "GET" && p === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(await readFile(PAGE));
  }
  if (m === "GET" && p.startsWith("/files/")) return serveFile(res, decodeURIComponent(p.slice("/files/".length)));

  if (m === "GET" && p === "/api/status") return send(res, 200, { games: await allStatus(), kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { name: v.name, goal: v.goal }])) });

  let r: RegExpExecArray | null;
  if ((r = /^\/api\/games\/([^/]+)$/.exec(p)) && m === "GET") return send(res, 200, await gameStatus(r[1]));

  // 编辑 yaml / hints.md：保存前两个文件一起校验（改了目标、步骤，提示的小节也要对得上）
  if ((r = /^\/api\/games\/([^/]+)\/(yaml|hints)$/.exec(p))) {
    const [, appId, kind] = r;
    if (!APP_ID.test(appId)) return send(res, 400, { error: "appId 不合法" });
    if (!existsSync(yamlPath(appId))) return send(res, 404, { error: "没有配置" });
    const path = kind === "yaml" ? yamlPath(appId) : hintsPath(appId);
    if (m === "GET") return send(res, 200, { text: (await readOr(path)) ?? (kind === "hints" ? newHintsMd(appId) : ""), file: `games/${path.split("/").pop()}` });
    if (m === "PUT") {
      const { text } = await body(req);
      if (typeof text !== "string") return send(res, 400, { error: "缺少 text" });
      const yaml = kind === "yaml" ? text : await readFile(yamlPath(appId), "utf8");
      const hints = kind === "hints" ? text : await readOr(hintsPath(appId));
      const { game, errors } = parseGame(yaml, `games/${appId}.yaml`, hints);
      if (!game) return send(res, 422, { errors });
      if (game.appId !== appId) return send(res, 422, { errors: [`appId 是 ${game.appId}，和文件名 ${appId} 不一致`] });
      await writeFile(path, text.endsWith("\n") ? text : text + "\n");
      return send(res, 200, { ok: true });
    }
  }

  if (m === "POST" && p === "/api/games") {
    const { appId, from } = await body(req);
    if (typeof appId !== "string" || !APP_ID.test(appId)) return send(res, 400, { error: "appId 只能用小写字母、数字、- 和 _" });
    if (existsSync(yamlPath(appId))) return send(res, 409, { error: `games/${appId}.yaml 已经存在` });
    if (from && (!APP_ID.test(from) || !existsSync(yamlPath(from)))) return send(res, 400, { error: `没有游戏 ${from}` });
    const text = await newGameYaml(appId, from || null);
    const hints = existsSync(hintsPath(appId)) ? await readFile(hintsPath(appId), "utf8") : newHintsMd(appId);
    const { game, errors } = parseGame(text, `games/${appId}.yaml`, hints);
    if (!game) return send(res, 422, { errors });
    await writeFile(yamlPath(appId), text);
    if (!existsSync(hintsPath(appId))) await writeFile(hintsPath(appId), hints);
    return send(res, 200, { ok: true });
  }

  if (m === "GET" && p === "/api/tasks") return send(res, 200, { tasks: tasks.map(taskView) });

  if (m === "POST" && p === "/api/tasks") {
    const { kind, appId = "", goalId = "" } = await body(req);
    const def = KINDS[kind];
    if (!def) return send(res, 400, { error: "不认识的任务" });
    if (kind !== "check") {
      let game;
      try {
        game = await loadGame(appId);
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      }
      if (def.goal && !game.goals[goalId]) return send(res, 400, { error: `${appId} 没有目标 ${goalId}` });
    }
    const dup = tasks.find((t) => t.exitCode === null && t.kind === kind && t.appId === appId && t.goalId === (def.goal ? goalId : ""));
    if (dup) return send(res, 409, { error: `同样的任务正在跑（#${dup.id}）` });
    return send(res, 200, taskView(startTask(kind, appId, goalId)));
  }

  if ((r = /^\/api\/tasks\/(\d+)\/log$/.exec(p)) && m === "GET") {
    const t = tasks.find((x) => x.id === Number(r![1]));
    if (!t) return send(res, 404, { error: "没有这个任务" });
    // since：已经拿到的总行数（含被截掉的）
    const since = Number(url.searchParams.get("since") ?? 0);
    const start = Math.max(0, since - t.dropped);
    return send(res, 200, { lines: t.log.slice(start), total: t.log.length + t.dropped, task: taskView(t) });
  }

  if ((r = /^\/api\/tasks\/(\d+)\/stop$/.exec(p)) && m === "POST") {
    const t = tasks.find((x) => x.id === Number(r![1]));
    if (!t) return send(res, 404, { error: "没有这个任务" });
    const { force } = await body(req);
    stopTask(t, !!force);
    return send(res, 200, taskView(t));
  }

  send(res, 404, { error: "没有这个接口" });
}

const portArg = process.argv.indexOf("--port");
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 4123;

createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: String((e as Error)?.message ?? e) });
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log(`游戏接入管理：http://127.0.0.1:${PORT}`);
});

// 关掉管理页面时，让还在跑的任务照常收尾
process.on("SIGINT", () => {
  const running = tasks.filter((t) => t.exitCode === null);
  if (!running.length) process.exit(0);
  console.log(`还有 ${running.length} 个任务在跑，已通知它们停止；再按一次 Ctrl+C 强制退出`);
  running.forEach((t) => stopTask(t, false));
  process.once("SIGINT", () => {
    running.forEach((t) => stopTask(t, true));
    process.exit(1);
  });
  const timer = setInterval(() => {
    if (tasks.every((t) => t.exitCode !== null)) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 500);
});
