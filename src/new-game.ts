/**
 * 自动配置（npm run g -- new <appId>）：人只给游戏 ID，程序生成初版的 games/<appId>.yaml 和 games/<appId>.hints.md。
 *
 *   1. 打开游戏（不调用 AI）：按模板配置用新账号打开，等游戏画布出现；读页面标题（游戏名）、画布尺寸（横竖屏），截一张图
 *   2. 查资料（一次 AI 调用，联网）：默认 DeepSeek（deepseek-flash + deepseek_web_search / deepseek_read_url 服务端联网），
 *      也可以 --research-backend cli 用 claude -p 的 WebSearch、WebFetch。确认日文正式名称，查官网、官方介绍、攻略，
 *      整理出玩法类型和提示候选，每条带出处
 *   3. 生成配置：yaml 按 games/_template.yaml 填 appId 和横竖屏；提示都标「（未验证）」，来源列在小节开头（只给人看），
 *      演示和训练会验证、补充它们
 *   4. 校验（和 check 一样），打印下一步
 *
 * 横竖屏以打开游戏测到的画布为准，测不出来才用资料里的说法，都没有就按竖屏并提示人确认。
 * 过程记录（截图、AI 查到的原始结果）在 runs/<appId>/new/<时间>/，不提交。已有 games/<appId>.yaml 时不覆盖，除非 --force。
 *
 * 用法：npm run g -- new <appId> [--force] [--no-probe] [--no-research] [--research-backend deepseek|cli]
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import type { Page } from "playwright";
import { z } from "zod";
import { cliBackend } from "./brain.js";
import { openGame } from "./browser.js";
import { goalConfig, parseGame, type Game } from "./config.js";
import { addUsage, emptyUsage, priceOf, type Llm } from "./llm/client.js";
import { gameHintsPath, gameTemplatePath, gameYamlPath, newGameDir, ROOT_DIR } from "./paths.js";

type Orientation = "portrait" | "landscape";

// ───────────────────────────── 1. 打开游戏 ─────────────────────────────

interface Canvas {
  /** 画布的绘制尺寸（像素） */
  w: number;
  h: number;
  /** 在页面上占的大小（CSS 像素） */
  cssW: number;
  cssH: number;
}

interface Probe {
  /** G123 页面标题，比如「クレヨンしんちゃん | ゲームスタート - G123」 */
  pageTitle: string;
  /** 各 frame 的标题（游戏 iframe 的标题有时是引擎名 + 中文名） */
  frameTitles: string[];
  canvas: Canvas | null;
  orientation: Orientation | null;
  shot: Buffer | null;
}

/** 所有 frame 里页面上最大的 canvas */
async function biggestCanvas(page: Page): Promise<Canvas | null> {
  let best: Canvas | null = null;
  for (const f of page.frames()) {
    const list = await f
      .evaluate(() =>
        [...document.querySelectorAll("canvas")].map((c) => {
          const r = c.getBoundingClientRect();
          return { w: c.width, h: c.height, cssW: Math.round(r.width), cssH: Math.round(r.height) };
        }),
      )
      .catch(() => [] as Canvas[]);
    for (const c of list) if (!best || c.cssW * c.cssH > best.cssW * best.cssH) best = c;
  }
  return best;
}

/**
 * 绘制尺寸宽明显大于高是横屏，反过来是竖屏；接近正方形判断不了。
 * 绘制尺寸还是 HTML 默认的 300×150（游戏还没设置，hotd 加载到一半就是这样）时看不出什么，改看页面上的大小。
 */
function orientationOf(c: Canvas): Orientation | null {
  const [w, h] = c.w === 300 && c.h === 150 ? [c.cssW, c.cssH] : [c.w, c.h];
  if (w > h * 1.1) return "landscape";
  if (h > w * 1.1) return "portrait";
  return null;
}

async function probe(game: Game): Promise<Probe> {
  const config = goalConfig(game, Object.keys(game.goals)[0]);
  config.browser.headless = true;
  const { width, height } = config.browser.viewport;
  const g = await openGame(config);
  try {
    // 游戏画布占到视口三成以上才算加载出来了；最多等 90 秒
    let canvas: Canvas | null = null;
    for (const deadline = Date.now() + 90_000; Date.now() < deadline; ) {
      canvas = await biggestCanvas(g.page);
      if (canvas && canvas.cssW * canvas.cssH >= 0.3 * width * height) break;
      await g.page.waitForTimeout(2000);
    }
    // 画布出现后多等一会儿，截图里才有游戏画面（不是黑屏、加载条）
    await g.page.waitForTimeout(10_000);
    // 再量一次：游戏加载完常常才设置画布的绘制尺寸
    canvas = (await biggestCanvas(g.page)) ?? canvas;
    const frameTitles = (
      await Promise.all(g.page.frames().map((f) => f.evaluate(() => document.title).catch(() => "")))
    ).filter((t) => t && t !== ".");
    return {
      pageTitle: await g.page.title(),
      frameTitles,
      canvas,
      orientation: canvas ? orientationOf(canvas) : null,
      shot: await g.page.screenshot(),
    };
  } finally {
    await g.close();
  }
}

/** 「クレヨンしんちゃん | ゲームスタート - G123」→「クレヨンしんちゃん」 */
const shortName = (title: string) => title.replace(/\s*-\s*G123\s*$/, "").split(" | ")[0].trim();

// ───────────────────────────── 2. 查资料 ─────────────────────────────

const ResearchSchema = z.object({
  nameJa: z.string().describe("日文正式名称"),
  genre: z.string().describe("玩法类型，一句中文，比如「掷骰子前进的大富翁 + 建造经营」"),
  orientation: z.enum(["portrait", "landscape", "unknown"]).describe("资料里明确写到的屏幕方向；没写填 unknown"),
  sources: z
    .array(
      z.object({
        url: z.string(),
        title: z.string(),
        kind: z.enum(["official", "g123", "guide", "wiki", "news", "video", "other"]),
      }),
    )
    .describe("实际打开看过、用上了的资料"),
  hints: z
    .array(
      z.object({
        section: z.enum(["通用", "levelup"]),
        text: z.string(),
        sources: z.array(z.number()).describe("出处在 sources 里的序号，从 1 开始"),
      }),
    )
    .describe("给 AI 的提示候选；没查到有用的就给空数组"),
  summary: z.string().describe("给人看：查到了什么、没查到什么、哪些不确定"),
});
type Research = z.infer<typeof ResearchSchema>;

const RESEARCH_SYSTEM = `你在帮一个自动玩 G123 网页游戏的 AI 做准备：给一款刚接入的游戏查资料，整理出给它的玩法提示。
这个 AI 只能看截图、点坐标。它要做的事：推进新手引导和主线，把账号升到 2 级；还要做创角、刷新、切换服务器这些打点校验。

## 查什么
1. 先确认游戏的日文正式名称：G123 页面标题常是简称，结合截图去搜。
2. 用 WebSearch、WebFetch 查官方网站、G123 上的游戏介绍、官方公告、可信的玩家攻略（攻略 wiki、攻略站）。优先官方；社区攻略用来补充具体玩法。
3. 重点了解：
   - 玩法类型；战斗是自动还是要手动操作（点击、选技能）
   - 新手引导大致的流程
   - 账号（玩家）等级、经验从哪里来，等级显示在哪里；不要和角色、设施、建筑的等级混淆
   - 升到 2 级之前要做的事，某些入口是否要到一定等级才开放
   - 容易误点或看不懂的界面
   - 切换服务器的入口在哪里

## 提示怎么写
- 每条一句话，写 AI 看着截图能照做、或能用来判断进展的事实。界面上的文字保留日文原文，比如「底部导航栏的「建築」」。
- 只写这款游戏特有的。不写通用规矩：按引导走、领奖励、不付费、点对话框推进剧情，这些 AI 已经知道。
- 不写角色强度、抽卡推荐、氪金建议这类和操作无关的内容。
- 资料里没写、只是你推测的不写；拿不准的不写。宁可少写，没查到就给空数组。
- section：所有目标都有用的写「通用」；只和升到 2 级有关的写「levelup」。
- sources 只列实际打开看过、用上了的资料；每条提示注明出处在 sources 里的序号（从 1 开始）。

## 输出
- 文字用中文，界面文字、游戏名保留日文。
- summary 写给人看：查到了什么、没查到什么、哪些不确定（比如正式名称拿不准、只有一篇资料）。
- 只输出要求的 JSON，字段必须是下面这些，不要嵌套、不要改字段名：
\`\`\`json
{
  "nameJa": "日文正式名称",
  "genre": "玩法类型，一句中文",
  "orientation": "portrait | landscape | unknown",
  "sources": [{ "url": "https://…", "title": "标题", "kind": "official | g123 | guide | wiki | news | video | other" }],
  "hints": [{ "section": "通用 | levelup", "text": "一条提示", "sources": [1] }],
  "summary": "查到了什么、没查到什么、哪些不确定"
}
\`\`\``;

type ResearchBackend = "deepseek" | "cli";

async function research(appId: string, p: Probe | null, backend: ResearchBackend): Promise<{ r: Research; costUsd: number; ms: number }> {
  const text = [
    `游戏 ID：${appId}`,
    `G123 测试环境地址：https://h5.stg.g123.jp/game/${appId}（你访问不了，只是让你知道 ID 的来历）`,
    p ? `G123 页面标题：${p.pageTitle}` : "（没有打开游戏，没有页面标题）",
    p?.frameTitles.length ? `页面里各个 frame 的标题：${p.frameTitles.join("；")}` : "",
    p?.shot ? "附图：用新账号打开游戏后的画面。" : "",
  ]
    .filter(Boolean)
    .join("\n");
  return backend === "deepseek" ? researchDeepseek(text, p?.shot ?? null) : researchCli(text, p?.shot ?? null);
}

/** 从模型输出里取 JSON：可能带 ```json 围栏或前后说明 */
function extractJson(s: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(s);
  const t = (fenced ? fenced[1] : s).trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`查资料没有返回 JSON：${s.slice(0, 300)}`);
  return t.slice(start, end + 1);
}

/** 默认：DeepSeek 的 Anthropic 兼容接口，用服务端联网搜索（deepseek_web_search）和读网页（deepseek_read_url） */
async function researchDeepseek(text: string, png: Buffer | null): Promise<{ r: Research; costUsd: number; ms: number }> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("查资料默认用 DeepSeek，需要 DEEPSEEK_API_KEY；或者加 --research-backend cli 用 Claude Code 订阅");
  const started = Date.now();
  const model = "deepseek-flash";
  const client = new Anthropic({ apiKey, baseURL: "https://api.deepseek.com/anthropic" });
  const content = [
    { type: "text" as const, text },
    ...(png
      ? [{ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: png.toString("base64") } }]
      : []),
  ];
  // DeepSeek 的服务端联网工具（Anthropic SDK 的 tools 类型里没有，按原始参数传）
  const msg = await client.messages.create({
    model,
    max_tokens: 16000,
    system: RESEARCH_SYSTEM,
    messages: [{ role: "user", content }],
    // 开着思考时 deepseek_web_search 是深度搜索：会自己搜、打开页面、在页面里找
    thinking: { type: "enabled" },
    tools: [
      { type: "deepseek_web_search", name: "deepseek_web_search" },
      { type: "deepseek_read_url", name: "deepseek_read_url" },
    ],
  } as unknown as Anthropic.MessageCreateParamsNonStreaming);
  const raw = msg.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("\n")
    .trim();
  const parsed = ResearchSchema.safeParse(JSON.parse(extractJson(raw)));
  if (!parsed.success) throw new Error(`查资料的结果格式不对：${parsed.error.message.slice(0, 400)}\n模型返回：${raw.slice(0, 1200)}`);
  const llm: Llm = { backend: "deepseek", model, effort: "medium", client, price: priceOf(model) };
  const usage = addUsage(emptyUsage(), llm, msg.usage);
  return { r: parsed.data, costUsd: usage.costUsd, ms: Date.now() - started };
}

/** 可选：走本机 Claude Code 订阅（claude -p 的 WebSearch、WebFetch），和游戏 yaml 里的 AI 兜底模型无关 */
async function researchCli(text: string, png: Buffer | null): Promise<{ r: Research; costUsd: number; ms: number }> {
  const { $schema: _, ...schema } = z.toJSONSchema(ResearchSchema);
  const backend = cliBackend({ model: { backend: "cli", name: "claude-opus-5-5", effort: "medium" } }, { tools: ["WebSearch", "WebFetch"] });
  const res = await backend.call({ system: RESEARCH_SYSTEM, text, png, schema });
  const parsed = ResearchSchema.safeParse(res.output);
  if (!parsed.success) throw new Error(`查资料的结果格式不对：${parsed.error.message.slice(0, 300)}`);
  return { r: parsed.data, costUsd: res.usage.costUsd, ms: res.ms };
}

// ───────────────────────────── 3. 生成配置 ─────────────────────────────

/** 模板去掉「#!」说明行、填上 appId；有头部说明、横屏时加进去 */
function yamlText(template: string, appId: string, opts: { header?: string[]; landscape?: string } = {}): string {
  let lines = template
    .split("\n")
    .filter((l) => !l.startsWith("#!"))
    .map((l) => l.replaceAll("__APP_ID__", appId));
  if (opts.header?.length) {
    const at = lines.findIndex((l) => l.startsWith("# yaml-language-server")) + 1;
    lines.splice(at, 0, ...opts.header.map((h) => `# ${h}`));
  }
  if (opts.landscape) {
    const at = lines.indexOf("browser:") + 1;
    if (at === 0) throw new Error("games/_template.yaml 里没有 browser: 小节，没法写横屏");
    lines.splice(at, 0, `  # ${opts.landscape}`, "  orientation: landscape");
  }
  return lines.join("\n");
}

const HINTS_HEAD = `只有「- 」开头的行交给 AI；其他文字只给人看。小节：「## 通用」所有目标都用，「## goalId」只对这个目标，「## goalId / stepId」只对这一步。`;

function hintsText(appId: string, r: Research | null, date: string): string {
  const out = [`# ${appId} 的提示`, "", HINTS_HEAD, ""];
  if (!r) {
    out.push("## 通用", "", `没有查资料（npm run g -- new --no-research，${date}）。演示后补。`, "");
    return out.join("\n");
  }
  const sourceLines = r.sources.map((s, i) => `[${i + 1}] ${s.title} ${s.url}`);
  for (const section of ["通用", "levelup"] as const) {
    const hs = r.hints.filter((h) => h.section === section);
    if (section === "levelup" && !hs.length) continue;
    out.push(`## ${section}`, "");
    if (section === "通用") {
      out.push(`来源：自动配置查到的资料（${date}），还没经过演示验证，提示前都标了「（未验证）」。正式名称「${r.nameJa}」；${r.genre}。`);
      if (sourceLines.length) out.push(...sourceLines);
      else out.push("没有找到可用的资料。");
    } else {
      out.push("来源：同上，未验证。");
    }
    out.push("");
    if (!hs.length) out.push("没查到有用的提示，演示后补。");
    for (const h of hs) {
      const refs = h.sources.filter((n) => n >= 1 && n <= r.sources.length);
      // 出处单独写一行 HTML 注释，只给人看：缩进的行会被当成续行、写在同一行会连着提示一起交给 AI
      const text = h.text.trim().replace(/\s*\n\s*/g, " ");
      out.push(`- （未验证）${text}`, ...(refs.length ? [`<!-- 出处 ${refs.map((n) => `[${n}]`).join("")} -->`] : []));
    }
    out.push("");
  }
  return out.join("\n");
}

// ───────────────────────────── 主流程 ─────────────────────────────

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function today(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      force: { type: "boolean", default: false },
      "no-probe": { type: "boolean", default: false },
      "no-research": { type: "boolean", default: false },
      "research-backend": { type: "string", default: "deepseek" },
    },
  });
  const appId = positionals[0];
  if (!appId) {
    console.error("用法：npm run g -- new <appId> [--force] [--no-probe] [--no-research] [--research-backend deepseek|cli]");
    process.exit(1);
  }
  const researchBackend = values["research-backend"] as ResearchBackend;
  if (!["deepseek", "cli"].includes(researchBackend)) {
    console.error(`--research-backend 只能是 deepseek（默认）或 cli：${researchBackend}`);
    process.exit(1);
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(appId)) throw new Error(`游戏 ID「${appId}」不对：只能用小写字母、数字、- 和 _`);
  const yamlPath = gameYamlPath(appId);
  const hintsPath = gameHintsPath(appId);
  if (!values.force && (existsSync(yamlPath) || existsSync(hintsPath))) {
    throw new Error(`games/${appId}.yaml 或 games/${appId}.hints.md 已经存在；要重新生成加 --force（会覆盖）`);
  }
  try {
    process.loadEnvFile(join(ROOT_DIR, ".env"));
  } catch {}

  const template = await readFile(gameTemplatePath, "utf8");
  const out = newGameDir(appId, timestamp());
  await mkdir(out, { recursive: true });
  const date = today();

  // 1. 打开游戏
  let p: Probe | null = null;
  if (!values["no-probe"]) {
    console.log(`━━ 1. 打开游戏 https://h5.stg.g123.jp/game/${appId}（不显示窗口，最多等 90 秒）`);
    const base = parseGame(yamlText(template, appId), `games/${appId}.yaml`);
    if (!base.game) throw new Error(`模板 games/_template.yaml 有误：\n${base.errors.join("\n")}`);
    p = await probe(base.game);
    if (p.shot) await writeFile(join(out, "probe.png"), p.shot);
    const c = p.canvas;
    console.log(`  页面标题：${p.pageTitle}`);
    if (p.frameTitles.length > 1) console.log(`  各 frame 标题：${p.frameTitles.join("；")}`);
    console.log(
      c
        ? `  游戏画布：绘制 ${c.w}×${c.h}，页面上 ${c.cssW}×${c.cssH} → ${p.orientation === "landscape" ? "横屏" : p.orientation === "portrait" ? "竖屏" : "接近正方形，判断不了"}`
        : "  没等到游戏画布（可能不是 canvas 游戏，或者加载太慢）",
    );
  }

  // 2. 查资料
  let r: Research | null = null;
  if (!values["no-research"]) {
    console.log(`\n━━ 2. 查资料（${researchBackend === "deepseek" ? "DeepSeek deepseek-flash，联网搜索" : "claude -p，联网搜索"}，一般要几分钟）`);
    const res = await research(appId, p, researchBackend);
    r = res.r;
    await writeFile(join(out, "research.json"), JSON.stringify(res, null, 2) + "\n");
    console.log(`  正式名称：${r.nameJa}；${r.genre}`);
    console.log(`  资料 ${r.sources.length} 篇，提示候选 ${r.hints.length} 条（${(res.ms / 1000).toFixed(0)} 秒，等价 $${res.costUsd.toFixed(3)}）`);
    for (const [i, s] of r.sources.entries()) console.log(`    [${i + 1}] ${s.kind} ${s.title} ${s.url}`);
    console.log(`  ${r.summary}`);
  }

  // 3. 生成配置
  console.log(`\n━━ 3. 生成配置`);
  const c = p?.canvas;
  let landscape: string | undefined;
  let orientationNote: string;
  if (p?.orientation) {
    orientationNote = `${p.orientation === "landscape" ? "横屏" : "竖屏"}：打开游戏测得画布 ${c!.w}×${c!.h}`;
    if (p.orientation === "landscape") landscape = `横屏：npm run g -- new 打开游戏测得画布 ${c!.w}×${c!.h}`;
    if (r && r.orientation !== "unknown" && r.orientation !== p.orientation) {
      orientationNote += `（资料说是${r.orientation === "landscape" ? "横屏" : "竖屏"}，以实测为准，请确认）`;
    }
  } else if (r && r.orientation !== "unknown") {
    orientationNote = `${r.orientation === "landscape" ? "横屏" : "竖屏"}：没测出来，按资料的说法，请确认`;
    if (r.orientation === "landscape") landscape = "横屏：npm run g -- new 没测出画布，按资料的说法，请确认";
  } else {
    orientationNote = "竖屏：没测出来、资料也没写，先按竖屏，请确认";
  }
  const header = [
    `${r?.nameJa ?? (p ? shortName(p.pageTitle) : appId)}${r ? `：${r.genre}` : ""}`,
    `npm run g -- new 自动生成（${date}），提示见 ${appId}.hints.md`,
  ];
  const yaml = yamlText(template, appId, { header, landscape });
  const hints = hintsText(appId, r, date);

  // 4. 校验后再写文件
  const { game, errors } = parseGame(yaml, `games/${appId}.yaml`, hints);
  if (!game) {
    await writeFile(join(out, `${appId}.yaml`), yaml);
    await writeFile(join(out, `${appId}.hints.md`), hints);
    throw new Error(`生成的配置有误（已存到 ${out}，games/ 没有改）：\n${errors.join("\n")}`);
  }
  for (const goalId of Object.keys(game.goals)) goalConfig(game, goalId);
  await writeFile(yamlPath, yaml);
  await writeFile(hintsPath, hints);
  await writeFile(join(out, "new.json"), JSON.stringify({ appId, date, orientationNote, probe: p && { ...p, shot: !!p.shot }, research: !!r }, null, 2) + "\n");

  const hintCount = hints.split("\n").filter((l) => l.startsWith("- ")).length;
  console.log(`  ✓ games/${appId}.yaml：${Object.keys(game.goals).length} 个目标（${Object.keys(game.goals).join("、")}）；${orientationNote}`);
  console.log(`  ✓ games/${appId}.hints.md：提示 ${hintCount} 条，都标了「（未验证）」`);
  console.log(`  过程记录：${out}`);
  console.log(`\n下一步：人类演示 npm run g -- demo ${appId} levelup`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
