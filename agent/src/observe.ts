/**
 * 第 1 步：打开游戏、截图、记录页面布局。
 *
 * 用法：
 *   npx tsx src/observe.ts goals/arifure-mvp.yaml [--wait 30] [--every 10] [--close] [--profile dir]
 *
 *   --wait    打开后观察多少秒（默认 30）
 *   --every   观察期间每隔多少秒截一张图（默认 10），方便看加载过程
 *   --close   截完图自动关闭浏览器；不加则保持打开，关掉窗口或按 Ctrl+C 结束
 *   --profile 用持久化 profile 继续同一个账号；不加则每次都是新账号
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { describeLayout, openGame } from "./browser.js";
import { loadConfig } from "./config.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");

// 读取 agent/.env（stg 的 Basic 认证等），不存在就跳过
try {
  process.loadEnvFile(join(AGENT_DIR, ".env"));
} catch {}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      wait: { type: "string", default: "30" },
      every: { type: "string", default: "10" },
      close: { type: "boolean", default: false },
      profile: { type: "string" },
      viewport: { type: "string" }, // 覆盖配置，如 450x900
      scale: { type: "string" },
    },
  });
  const configPath = positionals[0];
  if (!configPath) {
    console.error("用法：npx tsx src/observe.ts <goal.yaml> [--wait 30] [--every 10] [--close] [--profile dir]");
    process.exit(1);
  }
  const config = await loadConfig(configPath);
  if (values.viewport) {
    const [width, height] = values.viewport.split("x").map(Number);
    config.browser.viewport = { width, height };
  }
  if (values.scale) config.browser.scale = Number(values.scale);
  const waitSec = Number(values.wait);
  const everySec = Math.max(1, Number(values.every));

  const outDir = join(AGENT_DIR, "sessions", timestamp());
  const events: object[] = [];
  const log = (type: string, data: object = {}) => {
    const e = { t: new Date().toISOString(), type, ...data };
    events.push(e);
    console.log(`[${type}]`, JSON.stringify(data));
  };

  console.log(`打开 ${config.url}（${values.profile ? `profile: ${values.profile}` : "新账号"}）`);
  const started = Date.now();
  const game = await openGame(config, values.profile).catch((err: Error) => {
    if (err.message.includes("ERR_INVALID_AUTH_CREDENTIALS")) {
      throw new Error("页面要求 HTTP Basic 认证：请把账号密码填进 agent/.env（参考 agent/.env.example）");
    }
    throw err;
  });
  const { page, context } = game;
  await mkdir(outDir, { recursive: true });

  // 先只记录，第 4 步再加守卫（关闭弹窗、拉回游戏页）
  context.on("page", (p) => log("popup", { url: p.url() }));
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) log("navigate", { url: f.url() });
  });
  page.on("pageerror", (err) => log("pageerror", { message: err.message.slice(0, 200) }));

  log("opened", { url: page.url(), ms: Date.now() - started });

  const shots: string[] = [];
  for (let sec = 0; ; sec += everySec) {
    const target = Math.min(sec, waitSec);
    const elapsed = (Date.now() - started) / 1000;
    if (target > elapsed) await page.waitForTimeout((target - elapsed) * 1000);
    const name = `shot-${String(target).padStart(3, "0")}s.png`;
    await page.screenshot({ path: join(outDir, name) });
    shots.push(name);
    log("shot", { file: name });
    if (target >= waitSec) break;
  }

  const layout = await describeLayout(page);
  await writeFile(join(outDir, "layout.json"), JSON.stringify(layout, null, 2));
  await writeFile(
    join(outDir, "run.json"),
    JSON.stringify(
      { config: configPath, url: config.url, profile: values.profile ?? null, started: new Date(started).toISOString(), shots, events },
      null,
      2,
    ),
  );

  console.log("\n页面布局：");
  console.log(`  URL      ${layout.url}`);
  console.log(`  视口     ${layout.viewport.width}×${layout.viewport.height}，页面内容 ${layout.scroll.width}×${layout.scroll.height}`);
  for (const f of layout.iframes) {
    console.log(`  iframe   ${f.visible ? "" : "(隐藏) "}${f.x},${f.y} ${f.width}×${f.height}  ${f.src.slice(0, 100)}`);
  }
  console.log(`\n截图和布局已保存到 ${outDir}`);

  if (values.close) {
    await game.close();
    return;
  }
  console.log("浏览器保持打开，可以手动看看。关掉窗口或按 Ctrl+C 结束。");
  await new Promise<void>((done) => {
    context.on("close", () => done());
    process.on("SIGINT", () => game.close().then(done, done));
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
