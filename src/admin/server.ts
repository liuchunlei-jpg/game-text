/**
 * 游戏接入管理页面：本地常驻服务，只监听 127.0.0.1。
 *
 * 用法：npm run admin [-- --port 4123]，然后打开 http://127.0.0.1:4123
 *
 * 只展示现状，不做任何写的动作（不启动任务、不改文件）：
 * - 每款游戏走到哪个阶段、已经有哪些东西（每次请求现读 games/、autoscripts/、runs/）
 * - 打开 runs/、autoscripts/ 下的报告和截图
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { ROOT_DIR } from "../paths.js";
import { STEPS } from "../steps.js";
import { allStatus, gameStatus } from "./status.js";

const PAGE = join(import.meta.dirname, "page.html");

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

async function serveFile(res: ServerResponse, rel: string) {
  // 只开放 runs/ 和 autoscripts/ 下的文件
  const path = normalize(join(ROOT_DIR, rel));
  const ok = ["runs", "autoscripts"].some((d) => path.startsWith(join(ROOT_DIR, d) + sep));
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

  if (m !== "GET") return send(res, 405, { error: "管理页面只展示现状，不做写的动作" });
  if (p === "/api/status") return send(res, 200, { games: await allStatus(), steps: STEPS });
  const r = /^\/api\/games\/([a-z0-9][a-z0-9_-]*)$/.exec(p);
  if (r) return send(res, 200, await gameStatus(r[1]));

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
