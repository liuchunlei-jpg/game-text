/**
 * 配置修改建议（由 build-knowledge.ts 在生成知识后调用）：从这批局里提炼对配置的修改，人决定是否写回。
 *
 * - hints：AI 看每局的时间线（卡住、被拦截、预期没达成、经验），提出这款游戏特有的玩法说明，每条注明依据（哪一局哪一帧）
 * - limits：程序算，每一步在成功局里用的步数、分钟数的最大值 × 1.5
 *
 * text、success 不在建议范围内：success 是验收标准，agent 不能自己改。
 *
 * 产物（knowledge/<appId>/），没有这类建议就不写（删掉上次的）：
 *   suggested.hints.md  在 games/<appId>.hints.md 上改好的完整文件，每条前有「训练建议 #n」的注释，可以直接 diff
 *   suggested.yaml      在 games/<appId>.yaml 上改好上限的完整文件（保留注释），每处修改前有「训练建议 #n」的注释
 *   suggestions.md      每条建议的内容、理由、依据（链接到那一局的回放）
 */
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, type Document, type Node, type YAMLMap } from "yaml";
import { z } from "zod";
import { makeBackend } from "./brain.js";
import { goalConfig, HINTS_GAME_SECTION, parseGame, type Config, type Game } from "./config.js";
import { gameHintsPath, gameYamlPath } from "./paths.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 按可选字段读 */
type Json = any;

/** 一局（build-knowledge.ts 的 RunInfo 里用到的部分） */
export interface SuggestRun {
  goal: string;
  dir: string;
  stepIds: string[];
  okSteps: Set<string>;
  success: boolean;
}

/** 放大倍数：建议上限 = 实测最大值 × LIMIT_FACTOR */
const LIMIT_FACTOR = 1.5;
const MIN_STEPS = 10;
const MIN_MINUTES = 2;
/** 给 AI 的时间线每局最多多少行（太长的局只取有问题的帧和前后） */
const MAX_LINES_PER_RUN = 250;

/** 建议放在哪：game（所有目标共用）、goalId（没写 steps 的目标）、goalId/stepId */
type Scope = string;

export interface Suggestion {
  n: number;
  kind: "hints" | "limits";
  scope: Scope;
  /** hints：要加的一行（不带 "- "）；limits：新的上限 */
  hint?: string;
  limits?: { maxSteps: number; maxMinutes: number; was: { maxSteps?: number; maxMinutes?: number }; observed: { steps: number; minutes: number }; runs: number };
  reason: string;
  /** 依据：<goalId>/<局>#<帧> */
  evidence: string[];
}

// ───────────────────────────── limits ─────────────────────────────

async function readJson(path: string): Promise<Json | null> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** 每个成功的步骤用了多少步、多少分钟 → 建议上限（只在和现在的上限差得多时才建议） */
async function limitSuggestions(game: Game, runs: SuggestRun[]): Promise<Omit<Suggestion, "n">[]> {
  const out: Omit<Suggestion, "n">[] = [];
  for (const goal of new Set(runs.map((r) => r.goal))) {
    const config = goalConfig(game, goal);
    const multi = !!game.goals[goal].steps;
    for (const st of config.steps) {
      if (!st.act) continue; // 只等上报的步骤：上限是等待时间，不按实测收紧
      const used: { steps: number; minutes: number; run: string }[] = [];
      for (const r of runs.filter((r) => r.goal === goal && r.okSteps.has(st.id))) {
        const j = await readJson(join(r.dir, "run.json"));
        const s = (j?.goalSteps ?? []).find((x: Json) => x.id === st.id);
        // 早期的局没有 goalSteps：只有一步时整局就是这一步
        const steps = s?.steps ?? (config.steps.length === 1 ? j?.steps : undefined);
        const minutes = s?.minutes ?? (config.steps.length === 1 ? j?.minutes : undefined);
        if (typeof steps === "number" && typeof minutes === "number") used.push({ steps, minutes, run: basename(r.dir) });
      }
      if (!used.length) continue;
      const maxSteps = Math.max(...used.map((u) => u.steps));
      const maxMinutes = Math.max(...used.map((u) => u.minutes));
      const next = {
        maxSteps: Math.max(MIN_STEPS, Math.ceil(maxSteps * LIMIT_FACTOR)),
        maxMinutes: Math.max(MIN_MINUTES, Math.ceil(maxMinutes * LIMIT_FACTOR)),
      };
      const was = multi ? st.limits : config.limits;
      const differs = (a: number | undefined, b: number) => a === undefined || b < a * 0.7 || b > a;
      if (!differs(was.maxSteps, next.maxSteps) && !differs(was.maxMinutes, next.maxMinutes)) continue;
      const lots = used.length === 1 ? "只有 1 局，样本少，" : "";
      out.push({
        kind: "limits",
        scope: multi ? `${goal}/${st.id}` : goal,
        limits: { ...next, was: { maxSteps: was.maxSteps, maxMinutes: was.maxMinutes }, observed: { steps: maxSteps, minutes: maxMinutes }, runs: used.length },
        reason: `${lots}成功的 ${used.length} 局里这一步最多用了 ${maxSteps} 步、${maxMinutes} 分钟，上限取 ${LIMIT_FACTOR} 倍`,
        evidence: used.map((u) => `${goal}/${u.run}`),
      });
    }
  }
  return out;
}

// ───────────────────────────── hints（AI） ─────────────────────────────

const HintsSchema = z.object({
  hints: z
    .array(
      z.object({
        scope: z.string().describe("放在哪：game（这款游戏所有目标通用的玩法）、目标 id（没写 steps 的目标）、目标 id/步骤 id（只对这一步有用）"),
        text: z.string().describe("一条提示，一行，不带开头的 - "),
        reason: z.string().describe("为什么需要：时间线里出了什么问题、这条提示能省掉什么"),
        evidence: z.array(z.string()).describe("依据，格式 <目标 id>/<局>#<帧号>，比如 levelup/20261209-102535-run#12；至少一条，必须是时间线里出现过的帧"),
      }),
    )
    .describe("要加的提示；没有值得加的就给空数组"),
});

const HINTS_SYSTEM = `你在帮一个 AI 自动玩网页游戏的系统改进它的游戏配置。系统每一步把截图交给 AI，AI 按「目标描述 + 提示词（hints）」决定怎么操作。
你会拿到：当前配置里的 hints 和各目标、这批对局的时间线（每帧一行）、从对局里汇总的经验。请提出**要加进 hints 的提示**，让以后的对局少走弯路。

值得写的：
- 这款游戏特有的玩法、操作方法：AI 一开始做错、试了几次才找到办法的地方（卡住、预期没达成、反复同一个操作）
- 关键入口在哪（比如某个功能藏在哪个按钮里），用位置描述（"左上角头像"、"底部第二个按钮"），不要写像素坐标
- 看起来能点其实没用、或者必须等的地方

不要写的：
- 通用规矩（按新手引导走、点对话框推进剧情、领奖励、不付费、加载时等待、平台浮层不要点）：已经在系统提示词里
- 当前 hints 里已经有的意思
- 只在一局里偶然发生、和游戏玩法无关的事（网络卡顿等）
- 没有时间线依据的猜测

scope：对所有目标都有用的写 game；只对某个目标或某一步有用的写那个目标 id 或「目标 id/步骤 id」（必须是下面列出的）。
每条一行、简短、用中文，界面上的文字保留日文原文。宁缺毋滥：没有明显值得加的就给空数组。只输出要求的 JSON。`;

/** 一局的时间线：每帧一行 */
async function timeline(run: SuggestRun): Promise<string[]> {
  const files = (await readdir(run.dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const lines: { text: string; flag: boolean }[] = [];
  for (const f of files) {
    const j = JSON.parse(await readFile(join(run.dir, f), "utf8"));
    const r = j.record ?? {};
    const st = j.decision?.step;
    const n = Number(f.slice(0, 4));
    const goalStep = j.goalStep ?? run.stepIds[0];
    const src = j.auto === "loading" ? "加载跳过" : j.auto === "replay" ? "回放" : j.auto === "recover" ? "系统自救" : j.source === "human" ? "人类演示" : st ? "AI" : "AI 失败";
    const met = st ? { yes: "上步预期✓", no: "上步预期✗", unknown: "" }[st.prevExpectMet as string] : "";
    const flags = [
      met,
      j.stuck ? `卡住：${j.stuck.detail ?? j.stuck.kind}` : "",
      j.verdict?.ok === false ? `被拦截：${j.verdict.reason}` : "",
      r.note && j.auto === "recover" ? r.note : "",
      ...(st?.memoryWrites ?? []).filter((m: Json) => m.scope !== "subgoal").map((m: Json) => `记下经验：${m.text}`),
    ].filter(Boolean);
    const ev = (r.events ?? []).length ? `上报 ${r.events.join(",")}` : "";
    const text = [`#${n}`, run.stepIds.length > 1 ? `[${goalStep}]` : "", `[${src}]`, r.screen ?? "", "|", r.action ?? "", "|", r.result ?? "", st?.action?.reason ? `| 理由：${st.action.reason}` : "", ...flags.map((x) => `| ${x}`), ev ? `| ${ev}` : ""]
      .filter(Boolean)
      .join(" ");
    lines.push({ text, flag: flags.some((x) => x !== "上步预期✓") });
  }
  if (lines.length <= MAX_LINES_PER_RUN) return lines.map((l) => l.text);
  // 太长：保留有问题的帧和前后各 2 帧，中间省略
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (l.flag) for (let k = i - 2; k <= i + 2; k++) keep.add(k);
  });
  const out: string[] = [];
  let gap = false;
  lines.forEach((l, i) => {
    if (keep.has(i) && out.length < MAX_LINES_PER_RUN) {
      out.push(l.text);
      gap = false;
    } else if (!gap) {
      out.push("…");
      gap = true;
    }
  });
  return out;
}

async function hintsInput(game: Game, runs: SuggestRun[], facts: string[]): Promise<{ text: string; frames: Set<string>; scopes: Set<string> }> {
  const scopes = new Set<string>(["game"]);
  const goals: string[] = [];
  for (const goal of new Set(runs.map((r) => r.goal))) {
    const g = game.goals[goal];
    const lines = [`目标 ${goal}（${g.name}）：${g.text.trim()}${g.hints.trim() ? `\n  目标 hints：${g.hints.trim()}` : ""}`];
    if (g.steps) {
      for (const st of g.steps) {
        scopes.add(`${goal}/${st.id}`);
        lines.push(`  步骤 ${goal}/${st.id}（${st.name}）：${st.text.trim().split("\n")[0]}${st.hints.trim() ? `\n    步骤 hints：${st.hints.trim()}` : ""}`);
      }
    } else scopes.add(goal);
    goals.push(lines.join("\n"));
  }
  const frames = new Set<string>();
  const tls: string[] = [];
  for (const r of runs) {
    const tl = await timeline(r);
    const run = basename(r.dir);
    for (const l of tl) {
      const m = /^#(\d+)/.exec(l);
      if (m) frames.add(`${r.goal}/${run}#${Number(m[1])}`);
    }
    const okText = r.stepIds.length > 1 ? `成功的步骤：${[...r.okSteps].join("、") || "无"}` : r.success ? "成功" : "失败";
    tls.push(`局 ${r.goal}/${run}（${okText}）：\n${tl.join("\n")}`);
  }
  const text = [
    `[当前游戏 hints]\n${game.hints.trim() || "（无）"}`,
    `[目标]\n${goals.join("\n")}`,
    `[经验（从对局汇总）]\n${facts.join("\n") || "（无）"}`,
    `[对局时间线]（#帧号 [来源] 界面 | 动作 | 结果 | 理由 | 标记）\n${tls.join("\n\n")}`,
  ].join("\n\n");
  return { text, frames, scopes };
}

async function hintSuggestions(game: Game, config: Config, runs: SuggestRun[], facts: string[]): Promise<{ items: Omit<Suggestion, "n">[]; costUsd: number }> {
  const { text, frames, scopes } = await hintsInput(game, runs, facts);
  const cfg: Config = structuredClone(config);
  cfg.model.effort = "medium";
  const { $schema: _, ...schema } = z.toJSONSchema(HintsSchema);
  const r = await makeBackend(cfg).call({ system: HINTS_SYSTEM, text, png: null, schema });
  const parsed = HintsSchema.safeParse(r.output);
  if (!parsed.success) throw new Error(`AI 输出格式不对：${parsed.error.message.slice(0, 300)}`);
  const items: Omit<Suggestion, "n">[] = [];
  for (const h of parsed.data.hints) {
    const evidence = h.evidence.filter((e) => frames.has(e));
    const why = !h.text.trim() ? "内容为空" : !scopes.has(h.scope) ? `scope「${h.scope}」不存在` : !evidence.length ? `依据不是时间线里的帧：${h.evidence.join("、")}` : "";
    if (why) {
      console.log(`  ✗ 不采用提示「${h.text}」：${why}`);
      continue;
    }
    items.push({ kind: "hints", scope: h.scope, hint: h.text.trim().replace(/^-\s*/, ""), reason: h.reason, evidence });
  }
  return { items, costUsd: r.usage.costUsd };
}

// ───────────────────────────── 写 yaml ─────────────────────────────

/** 找到 scope 对应的 yaml 节点（game → 根；goalId → goals.<goalId>；goalId/stepId → 那一步） */
function scopeNode(doc: Document, scope: Scope): YAMLMap | null {
  if (scope === "game") return doc.contents as YAMLMap;
  const [goal, step] = scope.split("/");
  const g = doc.getIn(["goals", goal]);
  if (!isMap(g)) return null;
  if (!step) return g;
  const steps = g.get("steps");
  if (!isSeq(steps)) return null;
  return (steps.items.find((s) => isMap(s) && s.get("id") === step) as YAMLMap | undefined) ?? null;
}

const keyOf = (p: { key: unknown }) => (isScalar(p.key) ? p.key.value : p.key);
const pairOf = (node: YAMLMap, key: string) => node.items.find((p) => keyOf(p) === key);
const rangeOf = (n: unknown) => (n as Node | null)?.range ?? null;

/** 在原文上改：不重新序列化整个文件，原文的其他部分（注释、对齐、引号）一个字都不动 */
interface Edit {
  at: number;
  del: number;
  text: string;
}

const lineStart = (src: string, off: number) => src.lastIndexOf("\n", off - 1) + 1;
/** off 所在行的下一行开头 */
const nextLine = (src: string, off: number) => {
  const i = src.indexOf("\n", off);
  return i < 0 ? src.length : i + 1;
};
const indentOf = (src: string, off: number) => off - lineStart(src, off);
const sp = (n: number) => " ".repeat(n);
const note = (n: number[]) => `# 训练建议 ${n.map((x) => `#${x}`).join(" ")}（见 suggestions.md）`;

/** 这个映射里键的缩进 */
function keyIndent(src: string, node: YAMLMap): number {
  return indentOf(src, rangeOf(node.items[0].key)![0]);
}

/** 新键插在哪：before 这个键所在行的开头；没有就插在最后一个键的值后面那一行 */
function insertPoint(src: string, node: YAMLMap, before?: string): number {
  const b = before ? pairOf(node, before) : undefined;
  if (b) return lineStart(src, rangeOf(b.key)![0]);
  const last = node.items.at(-1)!;
  const end = (rangeOf(last.value) ?? rangeOf(last.key)!)[1];
  return src[end - 1] === "\n" ? end : nextLine(src, end);
}

function limitEdits(src: string, doc: Document, s: Suggestion): Edit[] {
  const node = scopeNode(doc, s.scope);
  if (!node || !s.limits) return [];
  const ind = keyIndent(src, node);
  const comment = `${sp(ind)}${note([s.n])}\n`;
  const want: [string, number][] = [
    ["maxSteps", s.limits.maxSteps],
    ["maxMinutes", s.limits.maxMinutes],
  ];
  const pair = pairOf(node, "limits");
  if (!pair || !isMap(pair.value)) {
    // 步骤里用一行的 { } 写法（和现有配置一致），目标用块写法；放在最后
    const text = s.scope.includes("/")
      ? `${sp(ind)}limits: { ${want.map(([k, v]) => `${k}: ${v}`).join(", ")} }\n`
      : `${sp(ind)}limits:\n${want.map(([k, v]) => `${sp(ind + 2)}${k}: ${v}\n`).join("")}`;
    return [{ at: insertPoint(src, node), del: 0, text: comment + text }];
  }
  const map = pair.value;
  const edits: Edit[] = [{ at: lineStart(src, rangeOf(pair.key)![0]), del: 0, text: comment }];
  for (const [k, v] of want) {
    const p = pairOf(map, k);
    if (p) {
      const r = rangeOf(p.value)!;
      edits.push({ at: r[0], del: r[1] - r[0], text: String(v) });
    } else if (map.flow) {
      // 插在最后一个值后面、} 前面的空白之前：{ a: 1 } → { a: 1, b: 2 }
      let at = src.lastIndexOf("}", rangeOf(map)![1]);
      while (src[at - 1] === " ") at--;
      edits.push({ at, del: 0, text: `, ${k}: ${v}` });
    } else {
      edits.push({ at: insertPoint(src, map), del: 0, text: `${sp(keyIndent(src, map))}${k}: ${v}\n` });
    }
  }
  return edits;
}

/** 按位置从后往前改；同一位置按生成顺序排在前面 */
function applyEdits(src: string, edits: Edit[]): string {
  const order = edits.map((e, i) => ({ ...e, i })).sort((a, b) => b.at - a.at || b.i - a.i);
  let out = src;
  for (const e of order) out = out.slice(0, e.at) + e.text + out.slice(e.at + e.del);
  return out;
}

/** 把上限建议改进 yaml 原文 */
export function suggestedYaml(src: string, list: Suggestion[]): string {
  const doc = parseDocument(src);
  return applyEdits(src, list.filter((s) => s.kind === "limits").flatMap((s) => limitEdits(src, doc, s)));
}

// ───────────────────────────── 写 hints.md ─────────────────────────────

/** scope → hints.md 的小节名 */
const sectionName = (scope: Scope) => (scope === "game" ? HINTS_GAME_SECTION : scope.split("/").join(" / "));
const normSection = (name: string) => name.replace(/\s*\/\s*/g, "/").trim();

/** 把提示建议加进 hints.md 原文：接在对应小节的最后一行内容后面，没有这个小节就加在文件末尾 */
export function suggestedHints(src: string, appId: string, list: Suggestion[]): string {
  const byScope = new Map<string, Suggestion[]>();
  for (const s of list.filter((s) => s.kind === "hints")) byScope.set(s.scope, [...(byScope.get(s.scope) ?? []), s]);
  return insertHintBlocks(
    src,
    appId,
    [...byScope].map(([scope, items]) => ({
      scope,
      lines: [`<!-- 训练建议 ${items.map((s) => `#${s.n}`).join(" ")}（见 suggestions.md） -->`, ...items.map((s) => `- ${s.hint}`)],
    })),
  );
}

/**
 * 往 hints.md 原文的小节里加几行：接在小节最后一行内容后面，没有这个小节就加在文件末尾。
 * scope：game（「## 通用」）、goalId、goalId/stepId。原文的其他部分不动。
 */
export function insertHintBlocks(src: string, appId: string, blocks: { scope: Scope; lines: string[] }[]): string {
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

function markdown(appId: string, list: Suggestion[], knowledgeDir: string, runs: SuggestRun[]): string {
  const runDir = new Map(runs.map((r) => [`${r.goal}/${basename(r.dir)}`, relative(knowledgeDir, r.dir)]));
  const link = (e: string) => {
    const [run, frame] = e.split("#");
    const dir = runDir.get(run);
    return dir ? `[${e}](${dir}/report.html${frame ? `#s${frame}` : ""})` : e;
  };
  const where = (scope: string) => (scope === "game" ? "游戏 hints（所有目标）" : scope.includes("/") ? `步骤 ${scope}` : `目标 ${scope}`);
  const lines = [
    `# ${appId}：配置修改建议`,
    "",
    `补提示的建议改在同目录的 \`suggested.hints.md\` 里，和 \`games/${appId}.hints.md\` 做 diff；改上限的建议改在 \`suggested.yaml\` 里，和 \`games/${appId}.yaml\` 做 diff。每处修改前有「训练建议 #n」的注释。`,
    `要采用就把需要的部分合并回 games/ 下的文件（注释可以删掉），再跑 \`npm run g -- check\`。`,
    "",
  ];
  if (!list.length) lines.push("这批局没有提出修改建议。");
  for (const s of list) {
    lines.push(`## #${s.n} ${s.kind === "hints" ? "补提示" : "改上限"}：${where(s.scope)}`, "");
    if (s.hint) lines.push(`> - ${s.hint}`, "");
    if (s.limits) {
      const w = s.limits.was;
      lines.push(`- maxSteps：${w.maxSteps ?? "（不限）"} → **${s.limits.maxSteps}**`, `- maxMinutes：${w.maxMinutes ?? "（不限）"} → **${s.limits.maxMinutes}**`, "");
    }
    lines.push(`理由：${s.reason}`, "", `依据：${s.evidence.map(link).join("、")}`, "");
  }
  return lines.join("\n");
}

/** 生成并写出建议；返回建议条数。AI 失败时只给 limits 建议 */
export async function writeSuggestions(game: Game, config: Config, knowledgeDir: string, runs: SuggestRun[], facts: string[]): Promise<{ count: number; costUsd: number }> {
  console.log("\n配置修改建议：");
  const items: Omit<Suggestion, "n">[] = [];
  let costUsd = 0;
  try {
    const h = await hintSuggestions(game, config, runs, facts);
    costUsd = h.costUsd;
    items.push(...h.items);
    console.log(`  AI 提示建议 ${h.items.length} 条，等价 $${h.costUsd.toFixed(4)}`);
  } catch (err) {
    console.error(`  AI 提示建议失败，跳过：${(err as Error).message.slice(0, 300)}`);
  }
  items.push(...(await limitSuggestions(game, runs)));
  const list: Suggestion[] = items.map((s, i) => ({ ...s, n: i + 1 }));

  const appId = game.appId;
  const hintsPath = gameHintsPath(appId);
  const yamlSrc = await readFile(gameYamlPath(appId), "utf8");
  const hintsSrc = existsSync(hintsPath) ? await readFile(hintsPath, "utf8") : "";
  const hasHints = list.some((s) => s.kind === "hints");
  const hasLimits = list.some((s) => s.kind === "limits");
  const yamlOut = hasLimits ? suggestedYaml(yamlSrc, list) : yamlSrc;
  const hintsOut = hasHints ? suggestedHints(hintsSrc, appId, list) : hintsSrc;
  const { errors } = parseGame(yamlOut, `games/${appId}.yaml`, hintsOut);
  if (errors.length) console.error(`  ⚠ 改出来的配置校验不通过（建议仍然写出，合并前要改）：\n    ${errors.join("\n    ")}`);

  const written: string[] = [];
  const put = async (name: string, on: boolean, text: string) => {
    const path = join(knowledgeDir, name);
    if (on) {
      await writeFile(path, text);
      written.push(name);
    } else await rm(path, { force: true });
  };
  await put("suggested.hints.md", hasHints, hintsOut);
  await put("suggested.yaml", hasLimits, yamlOut);
  await put("suggestions.md", true, markdown(appId, list, knowledgeDir, runs));
  for (const s of list) {
    const what = s.hint ? s.hint : `maxSteps ${s.limits!.maxSteps}，maxMinutes ${s.limits!.maxMinutes}`;
    console.log(`  #${s.n} [${s.scope}] ${what}`);
  }
  console.log(`  写到 ${knowledgeDir}：${written.join("、")}`);
  return { count: list.length, costUsd };
}
