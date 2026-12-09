/**
 * 生成跨局知识（本地运行，npm run knowledge）。跑局时知识只读，新知识只由这个脚本生成。
 *
 * 一条命令做完：
 *   1. 清空 knowledge/<appId>/runs/，用当前知识跑 3 局（每局新账号，逐局跑）存进去（本机保留，不提交）
 *   2. 用 runs/ 里成功的局汇总（不调用 AI）：画面指纹、AI 当时的决策和经验 → 界面库、跳转图、经验
 *   3. AI 整理（只发文字，一次调用）：合并同义界面、合并重复经验、总结通关路线；程序校验后才采用
 *   4. 打印和当前版本的差异，写到 knowledge/<appId>/，manifest.json 记版本
 *
 * runs/ 里始终是最近一批的局，不和更早的局累加。加 --no-play 跳过第 1 步，直接用 runs/ 里现有的局重新生成，
 * 调整生成逻辑时用。都失败时不生成知识（现有知识不变）。写入后不提交就不算发布；不满意用 git 撤销。
 *
 * 用法：npx tsx src/build-knowledge.ts goals/arifure-mvp.yaml [--no-play]
 */
import { spawn } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { makeBackend } from "./brain.js";
import { loadConfig, type Config } from "./config.js";
import { Knowledge, type Fact } from "./memory/knowledge.js";
import { StepSchema } from "./schema.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");
/** 每次生成跑几局 */
const RUNS = 3;
const BIG_CHANGE = 0.3;

interface RunInfo {
  dir: string;
  success: boolean;
  startedAt: string;
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function runInfo(dir: string): Promise<RunInfo> {
  let raw: any = {};
  try {
    raw = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  } catch {} // 中途崩溃的局没有 run.json，算失败
  return {
    dir,
    success: String(raw.stopReason ?? "").startsWith("成功"),
    startedAt: raw.startedAt ?? new Date().toISOString(),
  };
}

// ───────────────────────────── 跑局 ─────────────────────────────

/** 逐局调用 main.ts --for-knowledge（每局一个子进程、一个新账号），某局异常也继续 */
async function playRuns(configPath: string, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    console.log(`\n━━ 跑第 ${i}/${n} 局 ━━`);
    const code = await new Promise<number | null>((done) => {
      const child = spawn("npx", ["tsx", join(AGENT_DIR, "src/main.ts"), configPath, "--for-knowledge"], {
        cwd: AGENT_DIR,
        stdio: "inherit",
      });
      child.on("close", done);
    });
    if (code !== 0) console.log(`第 ${i} 局异常退出（退出码 ${code}），继续下一局`);
  }
}

// ───────────────────────────── 汇总 ─────────────────────────────

/** 回放这几局，生成知识；返回每局走过的界面流程（给 AI 总结路线用） */
async function aggregate(k: Knowledge, runs: RunInfo[]): Promise<string[]> {
  const paths: string[] = [];
  for (const run of runs) {
    const files = (await readdir(run.dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
    let prev: { screen: string; type: string; x: number | null; y: number | null; target: string; big: boolean } | null = null;
    const path: string[] = [];
    let n = 0;
    for (const f of files) {
      const j = JSON.parse(await readFile(join(run.dir, f), "utf8"));
      // 系统跳过的已知加载画面：仍然记一次"在加载画面上等待"，否则加载画面会从知识里丢掉
      if (j.auto === "loading" && j.hash && j.match?.name) {
        const name = k.learnScreen(j.hash, j.match.name, "loading", "wait");
        if (path.at(-1) !== `${name}（等待）`) path.push(`${name}（等待）`);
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
    paths.push(path.join(" → "));
    console.log(`  ${basename(run.dir)}：${n} 步`);
  }
  return paths;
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
    .array(z.object({ goal: z.string(), steps: z.array(z.string()) }))
    .describe("达成目标的通关路线"),
});
type Curation = z.infer<typeof CurateSchema>;

const CURATE_SYSTEM = `你在整理一个 AI 自动玩网页游戏用的知识库。知识库由程序从过去的对局记录汇总而来，有三类问题需要你处理：

1. 同一个界面有多个名字（每局的 AI 起名不一样）。把它们分组，每组选一个最清楚的名字保留。
   - 同一个界面 = 玩家看到的是同一个场景，而且该做的操作一样。只是叫法不同、对话内容不同、括号里的补充说明不同，都算同一个。
   - 有引导手指和没有引导手指算不同界面（该做的操作不同）；类型不同的绝不能合并。
   - 拿不准就不合并。
2. 内容重复的经验，合成一条；明显错误或没用的经验删掉。合并时不要编造原文没有的信息，坐标保留原文里的数字。
3. 根据"成功局的流程"，总结达成目标的通关路线：每一步写「界面：该做的操作」，界面用合并后的名字；只写各局共同的步骤，不写坐标；连续的加载等待合成一步。

只输出要求的 JSON。`;

function curateInput(config: Config, k: Knowledge, paths: string[]): string {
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
  return [
    `[目标]\n${config.goal.trim()}`,
    `[界面库]\n${screens.join("\n")}`,
    `[经验]\n${facts.join("\n") || "（无）"}`,
    `[成功局的流程]\n${paths.map((p, i) => `局 ${i + 1}：${p}`).join("\n")}`,
  ].join("\n\n");
}

/** 校验并采用 AI 的整理；不合规的建议跳过并打印原因 */
function applyCuration(k: Knowledge, c: Curation): void {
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
    g.facts.forEach((f) => touched.add(f!));
    k.mergeFacts(g.facts as Fact[], g.text);
    console.log(`  ✓ 合并经验 ${g.ids.join(",")} → ${g.text}`);
  }
  for (const d of drops) {
    if (!d.fact || touched.has(d.fact)) continue;
    k.facts = k.facts.filter((f) => f !== d.fact);
    console.log(`  ✓ 删除经验：${d.fact.text}（${d.reason}）`);
  }

  k.routes = c.routes.filter((r) => r.steps.length > 0);
  for (const r of k.routes) console.log(`  ✓ 路线「${r.goal}」：${r.steps.length} 步`);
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
  const [or, nr] = [old.routeLines().join("\n"), next.routeLines().join("\n")];
  if (or !== nr) console.log(`  路线：\n${nr.replace(/^/gm, "    ")}`);
}

// ───────────────────────────── 主流程 ─────────────────────────────

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "no-play": { type: "boolean", default: false } },
  });
  const configPath = positionals[0];
  if (!configPath) {
    console.error("用法：npx tsx src/build-knowledge.ts <goal.yaml> [--no-play]");
    process.exit(1);
  }
  const config = await loadConfig(configPath);
  const s = config.browser.scale;
  const shot = { width: config.browser.viewport.width * s, height: config.browser.viewport.height * s };
  const dir = join(AGENT_DIR, "knowledge", config.appId);
  const runsDir = join(dir, "runs");
  const listRuns = async () =>
    (await readdir(runsDir).catch(() => [] as string[])).filter((d) => d.endsWith("-run")).sort();

  // 1. 清空 runs/，跑 3 局（--no-play 跳过，直接用 runs/ 里现有的局）
  if (!values["no-play"]) {
    const old = await listRuns();
    for (const d of old) await rm(join(runsDir, d), { recursive: true, force: true });
    if (old.length) console.log(`清掉上一批的 ${old.length} 局`);
    await playRuns(configPath, RUNS);
  }
  const all = await Promise.all((await listRuns()).map((d) => runInfo(join(runsDir, d))));
  const ok = all.filter((r) => r.success);
  console.log(`\n━━ runs/ 里有 ${all.length} 局，成功 ${ok.length} 局 ━━`);
  if (!ok.length) {
    console.error(
      all.length
        ? `都没有成功：不生成知识，现有知识不变。这几局在 ${runsDir}，可以查看失败原因`
        : `${runsDir} 里没有局：先不加 --no-play 跑一次`,
    );
    process.exit(1);
  }

  // 2. 汇总
  const k = await Knowledge.load(dir, shot, true);
  const paths = await aggregate(k, ok);
  console.log(`汇总：界面 ${k.screens.length}、跳转 ${k.transitions.length}、经验 ${k.facts.length}`);

  // 3. AI 整理（失败就跳过，不影响写入）
  let curatedBy: string | null = null;
  const cfg: Config = structuredClone(config);
  cfg.model.effort = "medium";
  const { $schema: _, ...schema } = z.toJSONSchema(CurateSchema);
  console.log(`\nAI 整理（${cfg.model.name}）…`);
  try {
    const r = await makeBackend(cfg).call({ system: CURATE_SYSTEM, text: curateInput(config, k, paths), png: null, schema });
    const parsed = CurateSchema.safeParse(r.output);
    if (parsed.success) {
      applyCuration(k, parsed.data);
      curatedBy = cfg.model.name;
    } else {
      console.error(`  AI 输出格式不对，跳过整理：${parsed.error.message.slice(0, 300)}`);
    }
    console.log(`  用时 ${(r.ms / 1000).toFixed(1)}s，等价 $${r.usage.costUsd.toFixed(4)}`);
  } catch (err) {
    console.error(`  AI 整理失败，跳过：${(err as Error).message.slice(0, 300)}`);
  }

  // 4. 对比、写入
  printDiff(await Knowledge.load(dir, shot), k);
  const version = timestamp();
  await k.save({
    appId: config.appId,
    version,
    builtAt: new Date().toISOString(),
    sources: ok.map((r) => basename(r.dir)),
    curatedBy,
    counts: { screens: k.screens.length, transitions: k.transitions.length, facts: k.facts.length, routes: k.routes.length },
  });
  console.log(
    `\n已写入 ${dir}（版本 ${version}）。runs/ 保留，可以用 --no-play 重新生成。确认无误后提交到 git 即发布；不满意用 git 撤销。`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
