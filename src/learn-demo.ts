/**
 * 从演示学习（npm run g -- learn <appId> <goalId>；demo --learn 录完直接跑）：从人类演示里学到提示和初版知识。
 *
 *   1. 补标注（annotate.ts，每帧一次 AI 调用，几帧同时标）：演示帧补上界面名、理由、预期、引导标识、经验，变得和 AI 跑的局一样
 *   2. 提炼提示（一次 AI 调用，只发文字）：看补完标注的时间线，
 *      - 核对 hints.md 里标「（未验证）」的提示（自动配置从攻略查来的）：演示证实了就去掉标记，明显不符的停用（改成注释）
 *      - 提出新提示：目标靠什么达成、关键入口、成功是什么样、要等的地方……
 *      直接改 games/<appId>.hints.md，每处都带「人类演示」的来源注释，人在验收时看 git diff
 *   3. 生成知识（build-knowledge.ts 的 distill，不出配置建议）：界面库、跳转图、经验、路线、引导图标、回放脚本
 *
 * 每局演示学过就在 run.json 里记 learned，不重复学（--force 重来）。只学这个目标下的演示（runs/<appId>/<goalId>/demos/）。
 *
 * 用法：npm run g -- learn <appId> <goalId> [--force] [--no-knowledge]
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { annotateRun } from "./annotate.js";
import { makeBackend } from "./brain.js";
import { distill } from "./build-knowledge.js";
import { HINTS_GAME_SECTION, loadGame, goalConfig, parseGame, type Config, type Game } from "./config.js";
import { Knowledge } from "./memory/knowledge.js";
import { gameHintsPath, knowledgeDir, ROOT_DIR, runsDir } from "./paths.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 按可选字段读 */
type Json = any;

const UNVERIFIED = "（未验证）";

// ───────────────────────────── 提炼提示 ─────────────────────────────

const DemoHintsSchema = z.object({
  checks: z
    .array(
      z.object({
        id: z.number().describe("[当前提示] 里的编号"),
        verdict: z.enum(["confirmed", "contradicted", "unclear"]).describe("confirmed：时间线里能直接看到证实它；contradicted：和时间线明确矛盾；其他都是 unclear"),
        note: z.string().describe("一句话：时间线里看到了什么"),
        evidence: z.array(z.number()).describe("依据的帧号"),
      }),
    )
    .describe("对 [当前提示] 里每一条标了（未验证）的提示的判断"),
  add: z
    .array(
      z.object({
        scope: z.string().describe("放在哪：game（所有目标都有用）、目标 id、目标 id/步骤 id（必须是 [目标] 里列出的）"),
        text: z.string().describe("一条提示，一行，不带开头的 - "),
        evidence: z.array(z.number()).describe("依据的帧号，至少一个"),
      }),
    )
    .describe("要新加的提示；没有值得加的就给空数组"),
});

const HINTS_SYSTEM = `你在帮一个 AI 自动玩网页游戏的系统，从一局人类演示里学习这款游戏怎么玩。系统每一步把截图交给 AI，AI 按「目标 + 提示（hints）」决定怎么操作。
人是会玩的，他的操作就是正确做法。你会拿到：当前的提示（有些标了「（未验证）」，是从网上攻略查来的）、目标、这局演示的时间线（每个动作一行，已经由 AI 标注了界面和理由）。

## 任务一：核对（未验证）的提示
对每一条标了（未验证）的提示给出判断：
- confirmed：时间线里能直接看到证实它的操作或画面
- contradicted：和时间线明确矛盾（比如提示说入口在左上，人却一直在底部导航栏找到它）
- unclear：演示没有涉及，或者看不出来。拿不准就是 unclear

## 任务二：提出新提示
值得写的：
- 目标靠什么达成：比如玩家经验从哪来、人做了什么之后等级才上去（看上报 g_levelup 出现在哪一帧前后）
- 关键入口在哪：用位置描述（"底部导航栏第二个"、"左上角头像"），不写像素坐标
- 操作成功是什么样：画面变化小、但人接着去做下一件事了，说明已经成功；写清楚成功的标志
- 要等的地方：人停顿很久才操作的地方（在等动画、倒计时、加载）
- 引导结束后人去了哪里、按什么顺序做
- 容易误会的界面：比如画面上的等级其实是角色或设施的等级

不要写的：
- 通用规矩（按新手引导走、点对话框推进剧情、领奖励、不付费、加载时等待、平台浮层不要点）：系统提示词里已经有了
- 当前提示里已经有的意思
- 只在这一局偶然出现的事；没有时间线依据的猜测

每条一行、简短、用中文，界面文字保留日文原文。宁缺毋滥。只输出要求的 JSON。`;

interface HintLine {
  id: number;
  /** 在原文里的行号（从 0 开始） */
  line: number;
  section: string;
  text: string;
}

/** hints.md 里所有「- 」开头的提示，带所在小节 */
function hintLines(src: string): HintLine[] {
  const out: HintLine[] = [];
  let section = "";
  src.split("\n").forEach((l, i) => {
    const h = /^##\s+(.+)$/.exec(l);
    if (h) section = h[1].trim();
    else if (/^[-*]\s+/.test(l)) out.push({ id: out.length + 1, line: i, section, text: l.replace(/^[-*]\s+/, "").trim() });
  });
  return out;
}

/** 演示的时间线：每帧一行，带上 AI 补的标注 */
async function timeline(dir: string, multi: boolean): Promise<{ lines: string[]; frames: Set<number> }> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const lines: string[] = [];
  const frames = new Set<number>();
  for (const f of files) {
    const j: Json = JSON.parse(await readFile(join(dir, f), "utf8"));
    const n = Number(f.slice(0, 4));
    frames.add(n);
    const st = j.decision?.step;
    const r = j.record ?? {};
    const ann = j.decision?.annotated;
    const parts = [
      `#${n}`,
      multi ? `[${j.goalStep}]` : "",
      st ? `${st.screen.name}（${st.screen.type}）` : "（没标注）",
      `| ${r.action ?? ""} ${st?.action.target ?? ""}`,
      j.idleMs >= 3000 ? `| 按前停了 ${(j.idleMs / 1000).toFixed(0)} 秒` : "",
      `| ${r.result ?? ""}`,
      ann?.outcome ? `| 实际：${ann.outcome}` : "",
      st?.action.reason ? `| 理由：${st.action.reason}` : "",
      st?.guide ? "| 有引导标识" : "",
      (r.events ?? []).length ? `| 上报 ${r.events.join(",")}` : "",
      ...(st?.memoryWrites ?? []).map((m: Json) => `| 记下：${m.text}`),
    ];
    lines.push(parts.filter(Boolean).join(" "));
  }
  return { lines, frames };
}

interface HintsResult {
  confirmed: number;
  contradicted: number;
  added: number;
  costUsd: number;
}

/** scope → hints.md 的小节名：game 是「## 通用」，其余是 goalId 或 goalId / stepId */
const sectionName = (scope: string) => (scope === "game" ? HINTS_GAME_SECTION : scope.split("/").join(" / "));
const normSection = (name: string) => name.replace(/\s*\/\s*/g, "/").trim();

/**
 * 往 hints.md 原文的小节里加几行：接在小节最后一行内容后面，没有这个小节就加在文件末尾。
 * scope：game（「## 通用」）、goalId、goalId/stepId。原文的其他部分不动。
 */
function insertHintBlocks(src: string, appId: string, blocks: { scope: string; lines: string[] }[]): string {
  let lines = (src || `# ${appId} 的提示\n`).replace(/\n+$/, "").split("\n");
  for (const { scope, lines: block } of blocks) {
    const want = normSection(sectionName(scope));
    const head = lines.findIndex((l) => /^##\s/.test(l) && normSection(l.slice(3)) === want);
    if (head < 0) {
      lines = [...lines, "", `## ${sectionName(scope)}`, "", ...block];
      continue;
    }
    let end = lines.findIndex((l, i) => i > head && /^##?\s/.test(l));
    if (end < 0) end = lines.length;
    let at = end;
    while (at > head + 1 && !lines[at - 1].trim()) at--;
    lines = [...lines.slice(0, at), ...(at === head + 1 ? [""] : []), ...block, ...lines.slice(at)];
  }
  return lines.join("\n") + "\n";
}

async function learnHints(game: Game, config: Config, dir: string, label: string, date: string): Promise<HintsResult> {
  const path = gameHintsPath(game.appId);
  const src = existsSync(path) ? await readFile(path, "utf8") : "";
  const all = hintLines(src);
  const goal = game.goals[config.goalId];
  const scopes = new Set<string>(["game", ...(goal.steps ? goal.steps.map((s) => `${config.goalId}/${s.id}`) : [config.goalId])]);
  const { lines, frames } = await timeline(dir, !!goal.steps);
  const goalText = [
    `目标 ${config.goalId}（${goal.name}）：${goal.text.trim()}`,
    ...(goal.steps ?? []).map((s) => `  步骤 ${config.goalId}/${s.id}（${s.name}）：${s.text.trim().split("\n")[0]}`),
  ].join("\n");
  const text = [
    `[当前提示]（编号 [小节] 内容）\n${all.map((h) => `${h.id}. [${h.section}] ${h.text}`).join("\n") || "（无）"}`,
    `[目标]\n${goalText}`,
    `[演示时间线]（#帧号 界面 | 动作 | 结果 | 实际发生了什么 | 理由 | 上报）\n${lines.join("\n")}`,
  ].join("\n\n");

  const cfg: Config = structuredClone(config);
  cfg.model.effort = "medium";
  const { $schema: _, ...schema } = z.toJSONSchema(DemoHintsSchema);
  const r = await makeBackend(cfg).call({ system: HINTS_SYSTEM, text, png: null, schema });
  const parsed = DemoHintsSchema.safeParse(r.output);
  if (!parsed.success) throw new Error(`提炼提示的结果格式不对：${parsed.error.message.slice(0, 300)}`);
  const out: HintsResult = { confirmed: 0, contradicted: 0, added: 0, costUsd: r.usage.costUsd };
  const refs = (ev: number[]) => ev.filter((n) => frames.has(n)).map((n) => `#${n}`).join(" ");
  const safe = (s: string) => s.replaceAll("--", "—");

  // 核对：只动标了（未验证）的行；按行号改，不影响别的行
  const lines2 = src.split("\n");
  const after = new Map<number, string[]>();
  for (const c of parsed.data.checks) {
    const h = all.find((x) => x.id === c.id);
    if (!h || !h.text.startsWith(UNVERIFIED) || c.verdict === "unclear") continue;
    const ev = refs(c.evidence);
    if (!ev) continue;
    const body = h.text.slice(UNVERIFIED.length).trim();
    if (c.verdict === "confirmed") {
      lines2[h.line] = `- ${body}`;
      after.set(h.line, [`<!-- 人类演示证实（${label} ${ev}）：${safe(c.note)} -->`]);
      out.confirmed += 1;
      console.log(`  ✓ 证实：${body}（${ev}）`);
    } else {
      lines2[h.line] = `<!-- 人类演示不符，已停用（${label} ${ev}：${safe(c.note)}）：${safe(body)} -->`;
      out.contradicted += 1;
      console.log(`  ✗ 不符，停用：${body}（${ev}：${c.note}）`);
    }
  }
  let next = lines2.flatMap((l, i) => [l, ...(after.get(i) ?? [])]).join("\n");

  // 新提示：按小节分组，接在小节末尾
  const known = new Set(all.map((h) => h.text.replace(UNVERIFIED, "").trim()));
  const byScope = new Map<string, string[]>();
  for (const a of parsed.data.add) {
    const t = a.text.trim().replace(/^[-*]\s*/, "").replace(/\s*\n\s*/g, " ");
    const ev = refs(a.evidence);
    const why = !t ? "内容为空" : !scopes.has(a.scope) ? `小节「${a.scope}」不存在` : !ev ? "依据不是时间线里的帧" : known.has(t) ? "已经有了" : "";
    if (why) {
      console.log(`  ✗ 不采用「${t}」：${why}`);
      continue;
    }
    byScope.set(a.scope, [...(byScope.get(a.scope) ?? []), `- ${t}`, `<!-- 依据 ${ev} -->`]);
    out.added += 1;
    console.log(`  + [${a.scope}] ${t}（${ev}）`);
  }
  next = insertHintBlocks(
    next,
    game.appId,
    [...byScope].map(([scope, ls]) => ({ scope, lines: ["", `来源：人类演示（${date}，${label}），AI 看演示提炼。`, ...ls] })),
  );

  if (next === src) return out;
  const yamlPath = join(ROOT_DIR, "games", `${game.appId}.yaml`);
  const { errors } = parseGame(await readFile(yamlPath, "utf8"), `games/${game.appId}.yaml`, next);
  if (errors.length) {
    const bad = join(dir, "learned.hints.md");
    await writeFile(bad, next);
    throw new Error(`改出来的 hints.md 有误（存到 ${bad}，games/ 没改）：\n${errors.join("\n")}`);
  }
  await writeFile(path, next);
  return out;
}

// ───────────────────────────── 主流程 ─────────────────────────────

function today(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function learnDemos(appId: string, goalId: string, opts: { force?: boolean; knowledge?: boolean } = {}): Promise<void> {
  const game = await loadGame(appId);
  const config = goalConfig(game, goalId);
  const root = runsDir(appId, goalId, "demos");
  const dirs = (await readdir(root).catch(() => [] as string[])).filter((x) => x.endsWith("-run")).sort().map((x) => join(root, x));
  if (!dirs.length) throw new Error(`${root} 下没有演示：先录 npm run g -- demo ${appId} ${goalId}`);

  const shot = { width: config.browser.viewport.width * config.browser.scale, height: config.browser.viewport.height * config.browser.scale };
  const k = await Knowledge.load(knowledgeDir(appId), shot);
  let cost = 0;
  let learned = 0;
  for (const dir of dirs) {
    const runPath = join(dir, "run.json");
    if (!existsSync(runPath)) {
      console.log(`跳过 ${basename(dir)}：没有 run.json（录制中途退出）`);
      continue;
    }
    const run: Json = JSON.parse(await readFile(runPath, "utf8"));
    const label = relative(join(ROOT_DIR, "runs", appId), dir);
    if (run.learned?.hintsAt && !opts.force) {
      console.log(`跳过 ${label}：${run.learned.hintsAt.slice(0, 10)} 学过了（--force 重来）`);
      continue;
    }
    if (!(run.goalSteps ?? []).some((s: Json) => s.ok)) {
      console.log(`跳过 ${label}：一步都没达成`);
      continue;
    }
    console.log(`\n━━ ${label}：${run.steps} 个动作，${run.minutes} 分钟，${run.stopReason}`);

    console.log(`\n1. 补标注（${config.model.backend} ${config.model.name}，每帧一次，几帧同时标）`);
    const a = await annotateRun(dir, config, { force: opts.force, knownScreens: k.screens.map((s) => s.name) });
    cost += a.costUsd;
    console.log(`  标了 ${a.annotated} 帧${a.skipped ? `，之前标过 ${a.skipped} 帧` : ""}${a.failed ? `，失败 ${a.failed} 帧` : ""}，${a.seconds} 秒，等价 $${a.costUsd.toFixed(3)}`);

    console.log(`\n2. 提炼提示 → games/${appId}.hints.md`);
    const h = await learnHints(game, config, dir, label, today());
    cost += h.costUsd;
    console.log(`  证实 ${h.confirmed} 条，停用 ${h.contradicted} 条，新加 ${h.added} 条，等价 $${h.costUsd.toFixed(3)}`);

    run.learned = {
      annotatedAt: new Date().toISOString(),
      hintsAt: new Date().toISOString(),
      backend: config.model.backend,
      model: config.model.name,
      frames: { annotated: a.annotated + a.skipped, failed: a.failed },
      hints: { confirmed: h.confirmed, contradicted: h.contradicted, added: h.added },
      costUsd: Math.round((a.costUsd + h.costUsd) * 1000) / 1000,
    };
    await writeFile(runPath, JSON.stringify(run, null, 2));
    learned += 1;
  }

  if (learned && opts.knowledge !== false) {
    console.log(`\n3. 生成知识 → knowledge/${appId}/`);
    await distill(appId);
  }
  console.log(`\n从演示学习结束：学了 ${learned} 局演示，等价 $${cost.toFixed(3)}`);
  if (learned) {
    console.log(`看改动：git diff games/${appId}.hints.md knowledge/${appId}/`);
    console.log(`下一步：训练一轮 npm run g -- train ${appId} ${goalId}`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { force: { type: "boolean", default: false }, "no-knowledge": { type: "boolean", default: false } },
  });
  const [appId, goalId] = positionals;
  if (!appId || !goalId) {
    console.error("用法：npm run g -- learn <appId> <goalId> [--force] [--no-knowledge]");
    process.exit(1);
  }
  await learnDemos(appId, goalId, { force: values.force, knowledge: !values["no-knowledge"] });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
