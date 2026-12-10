/**
 * 生成跨局知识（npm run g -- knowledge <appId>；训练每一轮的"提炼"也调用这里的 distill）。跑局时知识只读，新知识只由这里生成。
 *
 *   1. 收集局（collectRuns）：每个目标的人类演示（runs/<appId>/<goalId>/demos/）+ 所有训练里每一轮的练习局、探索局（以前的训练还有自测局）
 *   2. 汇总（不调用 AI）：用**所有目标**局里成功的步骤 → 界面库、跳转图、经验（游戏本身的知识，各目标共用）
 *   3. AI 整理（只发文字，一次调用）：合并同义界面、合并重复经验、给每个有成功步骤的目标总结通关路线；程序校验后才采用
 *   4. 打印和当前版本的差异，写到 knowledge/<appId>/（共用部分）和 knowledge/<appId>/<goalId>/route.json
 *   5. 回放脚本（不调用 AI）：每个目标按 step 切段，每段把这一步成功、而且没走回放的局对齐成固定步骤
 *      → knowledge/<appId>/<goalId>/replay.json。每一步只用最近一次学到它的训练（加人类演示）；一局都没有的步骤沿用旧脚本里的那一段
 *   6. 配置修改建议（一次 AI 调用 + 程序算上限，见 suggest.ts）：所有局（含失败的）
 *      → knowledge/<appId>/suggested.hints.md、suggested.yaml、suggestions.md
 *
 * 成功按步计算（run.json 的 goalSteps）：失败局里成功了的步骤也参与汇总和回放，只扔掉没成功的步骤的帧。
 * 没写 steps 的目标只有一步，等于整局成功才算。早期的局没有 goalSteps，按整局成功与否算。
 * 所有局一步都没成功时不生成知识（现有知识不变），但仍然生成配置建议。写入后不提交就不算发布；不满意用 git 撤销。
 *
 * 用法：npx tsx src/build-knowledge.ts <appId>                 用现有的局重新生成全部知识
 *       npx tsx src/build-knowledge.ts <appId> --replay-only   只重新生成回放脚本（不调用 AI；知识版本号照样更新）
 *       npx tsx src/build-knowledge.ts <appId> --suggest-only  只重新生成配置建议
 * 跑局学习用 npm run g -- train（src/train/）。
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { makeBackend } from "./brain.js";
import { goalConfig, loadGame, type Config, type Game } from "./config.js";
import { writeGuides } from "./guide-build.js";
import { dhashFile } from "./hash.js";
import { bumpManifest, Knowledge, type Fact, type Manifest } from "./memory/knowledge.js";
import { goalKnowledgeDir, knowledgeDir, ROUND_PARTS, RUNS_DIR, runsDir } from "./paths.js";
import { buildReplay, loadReplay, saveReplay, type Canon, type ReplayRun } from "./replay.js";
import { StepSchema } from "./schema.js";
import { writeSuggestions } from "./suggest.js";

const BIG_CHANGE = 0.3;

export interface RunInfo extends ReplayRun {
  goal: string;
  /** 这个目标的所有 step id，按顺序（没写 steps 的目标只有 goalId） */
  stepIds: string[];
  /** 整局成功（所有步骤都完成） */
  success: boolean;
  /** 属于哪次训练（train/ 下的目录名）；人类演示为 null */
  train: string | null;
  startedAt: string;
}

/** manifest 里记的来源局：相对 runs/<appId>/<goalId>/，比如 demos/<时间>-run、train/<时间>/round-1/practice/<时间>-run */
const runLabel = (appId: string, r: RunInfo) => relative(join(RUNS_DIR, appId, r.goal), r.dir);

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function runInfo(goal: string, stepIds: string[], dir: string, train: string | null): Promise<RunInfo> {
  let raw: any = {};
  try {
    raw = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  } catch {} // 中途崩溃的局没有 run.json，算失败
  const success = String(raw.stopReason ?? "").startsWith("成功");
  // 早期的局没有 goalSteps：整局成功就算每一步都成功
  const okSteps = Array.isArray(raw.goalSteps)
    ? new Set<string>(raw.goalSteps.filter((s: any) => s.ok && stepIds.includes(s.id)).map((s: any) => s.id))
    : new Set(success ? stepIds : []);
  return { goal, dir, stepIds, okSteps, train, success, startedAt: raw.startedAt ?? new Date().toISOString() };
}

// ───────────────────────────── 汇总 ─────────────────────────────

/** 一局里每个成功的 step 走过的界面流程（给 AI 总结路线用） */
type RunPaths = Map<string, string[]>;

/** 回放这几局成功了的步骤，生成知识；返回每局每个成功 step 走过的界面流程 */
async function aggregate(k: Knowledge, runs: RunInfo[]): Promise<RunPaths[]> {
  const out: RunPaths[] = [];
  for (const run of runs) {
    const files = (await readdir(run.dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
    let prev: { screen: string; type: string; x: number | null; y: number | null; target: string; big: boolean } | null = null;
    const paths: RunPaths = new Map();
    let n = 0;
    let skipped = 0;
    for (const f of files) {
      const j = JSON.parse(await readFile(join(run.dir, f), "utf8"));
      // 没成功的步骤的帧不用（早期的局没有 goalStep，算第一步）；前后不算一次跳转
      const goalStep: string = j.goalStep ?? run.stepIds[0];
      if (!run.okSteps.has(goalStep)) {
        prev = null;
        skipped += 1;
        continue;
      }
      if (!paths.has(goalStep)) paths.set(goalStep, []);
      const path = paths.get(goalStep)!;
      // 指纹从截图重新算（存档里的 hash 可能是旧算法算的）
      if (j.hash) j.hash = await dhashFile(join(run.dir, f.replace(".json", ".png"))).catch(() => j.hash);
      // 系统跳过的已知加载画面：仍然记一次"在加载画面上等待"，否则加载画面会从知识里丢掉
      if (j.auto === "loading" && j.hash && j.match?.name) {
        const name = k.learnScreen(j.hash, j.match.name, "loading", "wait");
        if (path.at(-1) !== `${name}（等待）`) path.push(`${name}（等待）`);
        prev = null;
        n += 1;
        continue;
      }
      // 回放、引导标识做的步：没有 AI 决策，不学界面和跳转，但要算进流程。练习局大部分步骤是回放走的，
      // 不算的话流程只剩 AI 补的几步，AI 总结路线时各局一取共同步骤，主干（比如建造）就丢了。等画面对上的等待不算
      if (j.auto === "replay" && j.record?.target && j.record.actType !== "wait") {
        const entry = `${j.record.screen}（${j.record.actType} ${j.record.target}）`;
        if (path.at(-1) !== entry) path.push(entry); // 重试同一步只记一次
        prev = null;
        n += 1;
        continue;
      }
      // 系统自救步、AI 调用失败的步跳过，前后不算一次跳转
      const parsed = j.decision && j.hash ? StepSchema.safeParse(j.decision.step) : null;
      if (!parsed?.success) {
        prev = null;
        continue;
      }
      const st = parsed.data;
      const screen = k.learnScreen(j.hash, st.screen.name, st.screen.type, st.action.type);
      if (prev) {
        // 有效 = AI 判断预期达成，或画面大变化。不能只看 AI 的判断：它常把预期写成最终结果
        // （"漫画结束，进入剧情"），漫画翻了一页还在漫画里就判"没达成"，下一批局就不敢点漫画了
        const ok = st.prevExpectMet === "yes" || prev.big;
        k.recordTransition(prev.screen, prev, screen, ok);
      }
      for (const m of st.memoryWrites) {
        if (m.scope !== "subgoal") k.addFact(m.scope, m.scope === "fact" ? m.key : null, m.text, screen, run.startedAt);
      }
      const big = j.record?.bigChange ?? ((j.diff ?? 0) >= BIG_CHANGE || String(j.result ?? "").includes("大幅变化"));
      prev = { screen, type: st.action.type, x: st.action.x, y: st.action.y, target: st.action.target, big };
      path.push(`${screen}（${st.action.type} ${st.action.target}）`);
      n += 1;
    }
    out.push(paths);
    console.log(`  ${run.goal}/${basename(run.dir)}：${n} 步${skipped ? `（没成功的步骤 ${skipped} 帧不用）` : ""}`);
  }
  return out;
}

// ───────────────────────────── AI 整理 ─────────────────────────────

const CurateSchema = z.object({
  screenGroups: z
    .array(
      z.object({
        keep: z.string().describe("合并后用的名字，必须是 members 里的一个"),
        members: z.array(z.string()).describe("要合并的界面名（含 keep），都必须是界面库里的名字"),
        reason: z.string(),
      }),
    )
    .describe("同一个界面的不同叫法；没有就给空数组"),
  factGroups: z
    .array(
      z.object({
        ids: z.array(z.number()).describe("要合并的经验编号（至少 2 个）"),
        text: z.string().describe("合并后的一条经验，只能用这几条里已有的信息"),
        reason: z.string(),
      }),
    )
    .describe("内容重复的经验；没有就给空数组"),
  dropFacts: z
    .array(z.object({ id: z.number(), reason: z.string() }))
    .describe("明显错误或没有用的经验；拿不准就不要删"),
  routes: z
    .array(z.object({ goal: z.string().describe("目标的 id"), steps: z.array(z.string()) }))
    .describe("每个有成功局的目标一条通关路线"),
});
type Curation = z.infer<typeof CurateSchema>;

const CURATE_SYSTEM = `你在整理一个 AI 自动玩网页游戏用的知识库。知识库由程序从过去的对局记录汇总而来，有三类问题需要你处理：

1. 同一个界面有多个名字（每局的 AI 起名不一样）。把它们分组，每组选一个最清楚的名字保留。
   - 同一个界面 = 玩家看到的是同一个场景，而且该做的操作一样。只是叫法不同、对话内容不同、括号里的补充说明不同，都算同一个。
   - 有引导手指和没有引导手指算不同界面（该做的操作不同）；类型不同的绝不能合并。
   - 拿不准就不合并。
2. 内容重复的经验，合成一条；明显错误或没用的经验删掉。合并时不要编造原文没有的信息，坐标保留原文里的数字。
   只合并同一个界面的经验（开头的「[界面「X」]」相同，或者都没有）；合并后的文字不要带这个前缀。
   几条经验对同一件事说法互相矛盾（坐标对不上、做法不同）时，留证据多的（确认次数多的），其余删掉。
3. 根据每个目标"成功局的流程"，给这个目标总结一条通关路线：每一步写「界面：该做的操作」，界面用合并后的名字；只写这个目标各局共同的步骤，不写坐标；连续的加载等待合成一步。
   分步目标（流程按"第 N 步"分开列出）：按步骤顺序写，每一行开头加步骤名和竖线，比如「创角｜角色选择：点确认」；没列出的步骤不写。

只输出要求的 JSON。`;

/** 各目标成功步骤的流程：goalId → stepId → 每局一条 */
type GoalPaths = Map<string, Map<string, string[]>>;

function curateInput(game: Game, k: Knowledge, paths: GoalPaths): string {
  const screens = k.screens.map((s) => {
    const tr = k.transitionsFrom(s.name, 3);
    return (
      `- 「${s.name}」 类型 ${s.type}，见过 ${s.seen} 次` +
      (s.aliases.length ? `，别名：${s.aliases.join("、")}` : "") +
      (tr.length ? `\n  常见操作：${tr.join("；")}` : "")
    );
  });
  const facts = k.facts.map(
    (f, i) => `${i}. ${f.scope === "screen" ? `[界面「${f.screen}」] ` : ""}${f.text}${f.key ? `（key: ${f.key}）` : ""}（确认 ${f.count} 次）`,
  );
  const goals = [...paths].map(([id, bySteps]) => {
    const g = game.goals[id];
    const head = `目标 ${id}（${g.name}）：${g.text.trim()}`;
    const runs = (ps: string[], indent: string) => ps.map((p, i) => `${indent}局 ${i + 1}：${p}`);
    if (!g.steps) return [head, ...runs(bySteps.get(id) ?? [], "  ")].join("\n");
    const lines = [head];
    g.steps.forEach((st, i) => {
      const ps = bySteps.get(st.id);
      if (ps?.length) lines.push(`  第 ${i + 1} 步 ${st.id}（${st.name}）：${st.text.trim().split("\n")[0]}`, ...runs(ps, "    "));
    });
    return lines.join("\n");
  });
  return [
    `[界面库]\n${screens.join("\n")}`,
    `[经验]\n${facts.join("\n") || "（无）"}`,
    `[各目标成功局的流程]\n${goals.join("\n\n")}`,
  ].join("\n\n");
}

/** 校验并采用 AI 的整理；不合规的建议跳过并打印原因 */
function applyCuration(k: Knowledge, c: Curation, goals: Set<string>): void {
  const used = new Set<string>();
  for (const g of c.screenGroups) {
    const members = [...new Set(g.members)];
    const entries = members.map((m) => k.screens.find((s) => s.name === m));
    const why =
      members.length < 2
        ? "少于 2 个"
        : !members.includes(g.keep)
          ? "保留的名字不在组里"
          : entries.some((e) => !e)
            ? `有不存在的界面：${members.filter((_, i) => !entries[i]).join("、")}`
            : new Set(entries.map((e) => e!.type)).size > 1
              ? "类型不同"
              : members.some((m) => used.has(m))
                ? "和别的组重复"
                : "";
    if (why) {
      console.log(`  ✗ 不合并 ${members.join("、")}：${why}`);
      continue;
    }
    members.forEach((m) => used.add(m));
    k.mergeScreens(g.keep, members);
    console.log(`  ✓ 合并界面 → 「${g.keep}」：${members.filter((m) => m !== g.keep).join("、")}（${g.reason}）`);
  }

  // 编号指的是整理前的列表：先换成对象，再改
  const byId = (id: number): Fact | undefined => k.facts[id];
  const groups = c.factGroups.map((g) => ({ ...g, facts: [...new Set(g.ids)].map(byId) }));
  const drops = c.dropFacts.map((d) => ({ ...d, fact: byId(d.id) }));
  const touched = new Set<Fact>();
  for (const g of groups) {
    if (g.facts.length < 2 || g.facts.some((f) => !f || touched.has(f))) {
      console.log(`  ✗ 不合并经验 ${g.ids.join(",")}：编号不对或重复`);
      continue;
    }
    // 合并后挂在第一条的界面上：界面不同的合在一起，会把一个界面的经验挂到另一个界面上
    if (new Set(g.facts.map((f) => `${f!.scope}|${f!.screen}`)).size > 1) {
      console.log(`  ✗ 不合并经验 ${g.ids.join(",")}：属于不同界面`);
      continue;
    }
    g.facts.forEach((f) => touched.add(f!));
    k.mergeFacts(g.facts as Fact[], g.text);
    console.log(`  ✓ 合并经验 ${g.ids.join(",")} → ${g.text}`);
  }
  for (const d of drops) {
    if (!d.fact || touched.has(d.fact)) continue;
    k.facts = k.facts.filter((f) => f !== d.fact);
    console.log(`  ✓ 删除经验：${d.fact.text}（${d.reason}）`);
  }

  k.routes = [];
  for (const r of c.routes) {
    const why = !goals.has(r.goal) ? "不是有成功局的目标" : k.routes.some((x) => x.goal === r.goal) ? "重复" : !r.steps.length ? "没有步骤" : "";
    if (why) {
      console.log(`  ✗ 不采用路线「${r.goal}」：${why}`);
      continue;
    }
    k.routes.push(r);
    console.log(`  ✓ 路线「${r.goal}」：${r.steps.length} 步`);
  }
}

// ───────────────────────────── 对比 ─────────────────────────────

function printDiff(old: Knowledge, next: Knowledge): void {
  const names = (k: Knowledge) => new Set(k.screens.map((s) => s.name));
  const texts = (k: Knowledge) => new Set(k.facts.map((f) => (f.screen ? `[${f.screen}] ` : "") + f.text));
  const added = <T>(a: Set<T>, b: Set<T>) => [...b].filter((x) => !a.has(x));
  const [on, nn, of, nf] = [names(old), names(next), texts(old), texts(next)];
  console.log(`\n和当前版本（${old.version ?? "无"}）对比：`);
  console.log(
    `  界面 ${old.screens.length} → ${next.screens.length}，跳转 ${old.transitions.length} → ${next.transitions.length}，` +
      `经验 ${old.facts.length} → ${next.facts.length}，路线 ${old.routes.length} → ${next.routes.length}`,
  );
  for (const n of added(on, nn)) console.log(`  + 界面 ${n}`);
  for (const n of added(nn, on)) console.log(`  - 界面 ${n}`);
  for (const t of added(of, nf)) console.log(`  + 经验 ${t}`);
  for (const t of added(nf, of)) console.log(`  - 经验 ${t}`);
  for (const goal of new Set([...old.routes, ...next.routes].map((r) => r.goal))) {
    const [or, nr] = [old.routeLines(goal).join(), next.routeLines(goal).join()];
    if (or !== nr) console.log(`  路线「${goal}」：${nr || "（删除）"}`);
  }
}

// ───────────────────────────── 回放脚本 ─────────────────────────────

/** 界面名换成知识库里的规范名（别名表来自汇总和 AI 整理） */
const canonOf = (k: Knowledge): Canon => (name) => k.byName(name)?.name ?? name;

/** 每个有成功步骤的目标生成回放脚本（按 step 切段）；canon 把各局的界面名换成规范名，画面规则才能跨局凑到一起 */
async function writeReplays(appId: string, useful: RunInfo[], canon: Canon): Promise<void> {
  console.log("\n回放脚本（每段用这一步成功了的局对齐：回放做的步和 AI 补的步合起来，过半数局都有的步骤才保留；画面规则还参考正式运行的局里 AI 做的步）：");
  for (const goal of new Set(useful.map((r) => r.goal))) {
    const runs = useful.filter((x) => x.goal === goal);
    const stepIds = runs[0].stepIds;
    // 每一步只用最近一次有成功局的训练（加上人类演示）：旧训练的局可能是游戏更新前的。
    // 练习局开着回放，回放做的步也算进动作序列，所以每次训练的局都是完整的，脚本跟着最新的局走
    const latest = new Map<string, string | undefined>();
    for (const id of stepIds) latest.set(id, runs.filter((x) => x.train && x.okSteps.has(id)).map((x) => x.train!).sort().at(-1));
    const pick = (x: RunInfo) => new Set([...x.okSteps].filter((id) => x.train === null || x.train === latest.get(id)));
    // 只学规则的局也只用最近一次训练开始以后的（目录名开头是时间，和训练目录名同一格式）
    const fresh = (x: RunInfo, id: string) => !latest.get(id) || basename(x.dir).slice(0, 15) >= latest.get(id)!;
    const ruleOnly = (x: RunInfo, seq: Set<string>) => new Set([...x.okSteps].filter((id) => !seq.has(id) && fresh(x, id)));
    const inputs: ReplayRun[] = runs.map((x) => {
      const okSteps = pick(x);
      // 旧训练的局：只用 AI 做的步学规则（最近一次训练开始以后的才算）
      return { dir: x.dir, okSteps, ruleSteps: x.train === null ? new Set<string>() : ruleOnly(x, okSteps) };
    });
    const sessions = await sessionRuns(appId, goal, stepIds);
    for (const x of sessions) inputs.push({ dir: x.dir, okSteps: new Set(), ruleSteps: ruleOnly(x, new Set()) });
    const r = await buildReplay(goal, stepIds, inputs, canon);
    // 这些局里没学出来的步骤（比如局被删了），沿用旧回放脚本里的那一段
    const path = join(goalKnowledgeDir(appId, goal), "replay.json");
    const old = await loadReplay(path);
    const kept = (old?.segments ?? []).filter((seg) => runs[0].stepIds.includes(seg.goalStep) && !r.segments.some((x) => x.goalStep === seg.goalStep));
    if (kept.length) {
      r.segments = runs[0].stepIds.flatMap((id) => [...r.segments, ...kept].filter((seg) => seg.goalStep === id));
      console.log(`  ${goal}：沿用旧回放脚本里的 ${kept.map((x) => x.goalStep).join("、")}`);
    }
    await saveReplay(path, r);
    const multi = runs[0].stepIds.length > 1;
    console.log(`  ${goal}：${r.segments.length ? "" : "没有生成出步骤"}`);
    for (const seg of r.segments) {
      const extra = seg.ruleSources?.length ? `；画面规则另外参考了 ${seg.ruleSources.length} 局回放过的、正式运行的局里 AI 做的步` : "";
      console.log(`    ${multi ? `${seg.goalStep}：` : ""}${seg.steps.length} 步（${seg.sources.length} 局对齐${extra}）`);
      for (const [i, s] of seg.steps.entries()) {
        const a = s.action;
        const where = "x" in a ? `(${a.x},${a.y})` : "";
        console.log(`      ${i + 1}. ${s.screen}：${a.type}${where} ${s.target}（${s.support} 局有）`);
      }
      for (const r of seg.rules) {
        const a = r.action;
        const where = "x" in a ? `(${a.x},${a.y})` : "";
        console.log(`      规则：看到「${r.screen}」就 ${a.type}${where}（各局共做了 ${r.count} 次，指纹差阈值 ${r.dist}）`);
      }
    }
  }
}

// ───────────────────────────── 主流程 ─────────────────────────────

/** 一个目标的所有训练目录名（train/ 下，按时间排） */
export async function trainNames(appId: string, goal: string): Promise<string[]> {
  const dir = runsDir(appId, goal, "train");
  return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

/** 正式运行、单独跑的验证：sessions/ 下的局和 <时间>-verify/ 里的每一局 */
async function sessionDirs(appId: string, goal: string): Promise<string[]> {
  const dir = runsDir(appId, goal, "sessions");
  const dirs = await runDirs(dir);
  for (const v of (await readdir(dir).catch(() => [] as string[])).filter((x) => x.endsWith("-verify")).sort()) dirs.push(...(await runDirs(join(dir, v))));
  return dirs;
}

/** 学引导标识用的局：所有目标的训练局（不论成败）和正式运行、验证的局；只用其中 AI 标注过的帧 */
async function guideDirs(appId: string, game: Game, all: RunInfo[]): Promise<string[]> {
  // 人类演示补过标注（learn-demo.ts）才有引导框；没补的帧没有 decision，guide-build 自己会跳过
  const dirs = all.map((r) => r.dir);
  for (const goal of Object.keys(game.goals)) dirs.push(...(await sessionDirs(appId, goal)));
  return dirs;
}

/** 正式运行、单独跑的验证里有成功步骤的：只拿来学画面规则 */
async function sessionRuns(appId: string, goal: string, stepIds: string[]): Promise<RunInfo[]> {
  const out: RunInfo[] = [];
  for (const d of await sessionDirs(appId, goal)) {
    const x = await runInfo(goal, stepIds, d, null);
    if (x.okSteps.size) out.push(x);
  }
  return out;
}

/** 目录下的 <时间>-run（完整路径，按时间排） */
async function runDirs(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [] as string[])).filter((x) => x.endsWith("-run")).sort().map((x) => join(dir, x));
}

/**
 * 生成知识用的局：每个目标的人类演示（demos/）+ 所有训练里每一轮的练习局、探索局（以前的训练还有自测局）。
 * 配置里没有的目标不算。验证局、正式运行的局（sessions/）不在这里：只在生成回放脚本时拿来学画面规则（见 sessionRuns）。
 * 游戏大改版、旧训练的局不想要了：删掉 runs/<appId>/<goalId>/train/ 下旧的训练目录再生成。
 */
export async function collectRuns(appId: string, game: Game): Promise<RunInfo[]> {
  const all: RunInfo[] = [];
  for (const goal of Object.keys(game.goals)) {
    const stepIds = goalConfig(game, goal).steps.map((s) => s.id);
    for (const d of await runDirs(runsDir(appId, goal, "demos"))) all.push(await runInfo(goal, stepIds, d, null));
    for (const train of await trainNames(appId, goal)) {
      const dir = join(runsDir(appId, goal, "train"), train);
      const rounds = (await readdir(dir).catch(() => [] as string[])).filter((d) => /^round-\d+$/.test(d));
      rounds.sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
      for (const r of rounds) {
        for (const part of ROUND_PARTS) {
          for (const d of await runDirs(join(dir, r, part))) all.push(await runInfo(goal, stepIds, d, train));
        }
      }
    }
  }
  return all;
}

export interface DistillResult {
  /** 有没有生成知识（所有局一步都没成功时不生成，现有知识不变） */
  ok: boolean;
  version: string | null;
  /** AI 整理、配置建议的花费（等价美元） */
  costUsd: number;
}

/**
 * 用现有的局生成知识：汇总 → AI 整理 → 写入 knowledge/<appId>/ → 回放脚本 → 配置建议（suggest 为 true 时）。
 * only：replay 只重新生成回放脚本（不调用 AI，更新版本号）；suggest 只重新生成配置建议。
 * 训练每一轮提炼时调用（只在最后一轮生成配置建议），也可以单独运行（npm run g -- knowledge）。
 */
export async function distill(appId: string, opts: { suggest: boolean; only?: "replay" | "suggest" } = { suggest: true }): Promise<DistillResult> {
  const game = await loadGame(appId);
  const config = goalConfig(game, Object.keys(game.goals)[0]); // 整理时用游戏的模型设置
  const s = config.browser.scale;
  const shot = { width: config.browser.viewport.width * s, height: config.browser.viewport.height * s };
  const dir = knowledgeDir(appId);
  let costUsd = 0;

  const all = await collectRuns(appId, game);
  const demos = all.filter((r) => r.train === null).length;
  /** 至少有一步成功的局：只用其中成功了的步骤 */
  const useful = all.filter((r) => r.okSteps.size > 0);
  console.log(`\n━━ 各目标的局（人类演示 + 所有训练）${demos ? `，其中人类演示 ${demos} 局` : ""} ━━`);
  for (const goal of Object.keys(game.goals)) {
    const rs = all.filter((r) => r.goal === goal);
    if (!rs.length) continue;
    console.log(`  ${goal}：${rs.length} 局，整局成功 ${rs.filter((r) => r.success).length} 局`);
    const stepIds = rs[0].stepIds;
    if (stepIds.length > 1) {
      console.log(`    各步成功：${stepIds.map((id) => `${id} ${rs.filter((r) => r.okSteps.has(id)).length}`).join("，")}`);
    }
  }
  // 配置建议用所有局（含失败的）：失败的局正是最需要补提示的
  const factLines = (k: Knowledge) => k.facts.map((f) => `${f.screen ? `[界面「${f.screen}」] ` : ""}${f.text}`);
  const suggest = async (k: Knowledge) => {
    costUsd += (await writeSuggestions(game, config, dir, all, factLines(k))).costUsd;
  };
  if (opts.only === "suggest") {
    await suggest(await Knowledge.load(dir, shot));
    return { ok: true, version: null, costUsd };
  }
  if (!useful.length) {
    console.error(
      all.length
        ? `所有局一步都没有成功：不生成知识，现有知识不变。局在 ${join(RUNS_DIR, appId)}，可以查看失败原因`
        : `${join(RUNS_DIR, appId)} 下没有训练局和人类演示：先训练（npm run g -- train ${appId} <goalId>）`,
    );
    if (all.length && opts.suggest) await suggest(await Knowledge.load(dir, shot));
    return { ok: false, version: null, costUsd };
  }
  if (opts.only === "replay") {
    await writeReplays(appId, useful, canonOf(await Knowledge.load(dir, shot)));
    await writeGuides(join(dir, "guides"), await guideDirs(appId, game, all));
    // 回放脚本、引导标识变了，跑局的表现就可能变：知识版本号要变，验证结果才看得出过期
    const version = await bumpManifest(dir, timestamp());
    if (version) console.log(`\n知识版本更新为 ${version}`);
    return { ok: true, version, costUsd };
  }

  // 汇总（共用部分用所有目标的局里成功了的步骤）
  const k = await Knowledge.load(dir, shot, true);
  const runPaths = await aggregate(k, useful);
  const paths: GoalPaths = new Map();
  useful.forEach((r, i) => {
    if (!paths.has(r.goal)) paths.set(r.goal, new Map());
    const bySteps = paths.get(r.goal)!;
    for (const [id, p] of runPaths[i]) bySteps.set(id, [...(bySteps.get(id) ?? []), p.join(" → ")]);
  });
  console.log(`汇总：界面 ${k.screens.length}、跳转 ${k.transitions.length}、经验 ${k.facts.length}`);

  // AI 整理（失败就跳过，不影响写入；这时没有路线）
  let curatedBy: string | null = null;
  const cfg: Config = structuredClone(config);
  cfg.model.effort = "medium";
  const { $schema: _, ...schema } = z.toJSONSchema(CurateSchema);
  console.log(`\nAI 整理（${cfg.model.name}）…`);
  try {
    const r = await makeBackend(cfg).call({ system: CURATE_SYSTEM, text: curateInput(game, k, paths), png: null, schema });
    costUsd += r.usage.costUsd;
    const parsed = CurateSchema.safeParse(r.output);
    if (parsed.success) {
      applyCuration(k, parsed.data, new Set(paths.keys()));
      curatedBy = cfg.model.name;
    } else {
      console.error(`  AI 输出格式不对，跳过整理：${parsed.error.message.slice(0, 300)}`);
    }
    console.log(`  用时 ${(r.ms / 1000).toFixed(1)}s，等价 $${r.usage.costUsd.toFixed(4)}`);
  } catch (err) {
    console.error(`  AI 整理失败，跳过：${(err as Error).message.slice(0, 300)}`);
  }

  // 对比、写入
  printDiff(await Knowledge.load(dir, shot), k);
  const version = timestamp();
  const goals: Manifest["goals"] = {};
  for (const goal of paths.keys()) {
    const runs = useful.filter((r) => r.goal === goal);
    goals[goal] = {
      sources: runs.map((r) => runLabel(appId, r)),
      steps: Object.fromEntries(runs[0].stepIds.map((id) => [id, runs.filter((r) => r.okSteps.has(id)).map((r) => runLabel(appId, r))])),
      route: k.routes.some((r) => r.goal === goal),
    };
  }
  await k.save({
    appId,
    version,
    builtAt: new Date().toISOString(),
    curatedBy,
    counts: { screens: k.screens.length, transitions: k.transitions.length, facts: k.facts.length, routes: k.routes.length },
    goals,
  });
  await writeReplays(appId, useful, canonOf(k));
  await writeGuides(join(dir, "guides"), await guideDirs(appId, game, all));
  if (opts.suggest) await suggest(k);
  console.log(`\n已写入 ${dir}（版本 ${version}）。确认无误后提交 knowledge/ 即发布；不满意用 git 撤销。`);
  return { ok: true, version, costUsd };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "replay-only": { type: "boolean", default: false },
      "suggest-only": { type: "boolean", default: false },
      "no-play": { type: "boolean", default: false }, // 旧写法，现在本来就不跑局
    },
  });
  const [appId, extra] = positionals;
  if (!appId || extra) {
    console.error(
      "用法：npx tsx src/build-knowledge.ts <appId> [--replay-only | --suggest-only]\n" +
        "  用现有的局（人类演示 + 所有训练）重新生成知识；跑局学习改用 npm run g -- train <appId> <goalId>",
    );
    process.exit(1);
  }
  const only = values["replay-only"] ? "replay" : values["suggest-only"] ? "suggest" : undefined;
  const r = await distill(appId, { suggest: true, only });
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
