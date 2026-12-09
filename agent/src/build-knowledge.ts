/**
 * 生成跨局知识（本地运行）。跑局时知识只读，新知识只由这个脚本生成。
 *
 * 只用"生成知识专用的局"：knowledge/<appId>/runs/ 下的局，由 --play 跑出来（main.ts --for-knowledge）。
 * 正式运行（npm start）的局在 sessions/<appId>/，不会被用到。两种用法：
 *
 *   - 用已经跑过的局生成：直接运行
 *   - 先跑新局再生成：加 --play N，先用当前知识跑 N 局（每局新账号，逐局跑），再生成
 *
 * 生成步骤：
 *   1. 选局：runs/ 下成功的局（run.json 的 stopReason 以"成功"开头）
 *   2. 汇总（不调用 AI）：回放每一步的画面指纹和 AI 当时的决策，得到界面库、跳转图、经验
 *   3. AI 整理（只发文字，一次调用）：合并同义界面、合并重复经验、总结通关路线；程序校验后才采用
 *   4. 和当前版本对比，打印差异；写到 knowledge/<appId>/，manifest.json 记版本和来源局
 *
 * 每次都从选中的局重新生成，不在旧知识上累加；旧版本靠 git 回退。
 * runs/ 里每局的 json 提交进仓库（截图不提交），所以只用仓库就能重新生成同一版知识。
 *
 * 用法：
 *   npx tsx src/build-knowledge.ts goals/arifure-mvp.yaml [--play N [--fresh | --reset]] [--since 20261208] [--include-failed] [--no-ai] [--dry-run]
 *
 *   --play N         先跑 N 局再生成；--max-steps / --max-cost 传给每一局。新局追加到 runs/，默认和旧局一起用
 *   --fresh          和 --play 一起用：只用这次新跑的局生成（游戏更新后用）；旧局留在 runs/ 里，只是不用
 *   --reset          和 --play 一起用：先跑新局，至少有一局成功才删掉 runs/ 里所有旧局，再只用新局生成；
 *                    新局全部失败就什么都不删、不生成。删掉的 json 在 git 历史里还能找回，截图删了就没了
 *   --since          只用这一天（含）之后的局，格式 YYYYMMDD
 *   --include-failed 失败、中断的局也用
 *   --no-ai          跳过 AI 整理
 *   --dry-run        只打印差异，不写文件
 */
import { spawn } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { z } from "zod";
import { makeBackend } from "./brain.js";
import { loadConfig, type Config } from "./config.js";
import { dhash } from "./hash.js";
import { Knowledge, type Fact } from "./memory/knowledge.js";
import { StepSchema } from "./schema.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");
const BIG_CHANGE = 0.3;

interface RunInfo {
  dir: string;
  /** run.json 原文 */
  raw: any;
  success: boolean;
  startedAt: string;
  shotWidth: number | null;
}

/** 目录名 20261208-172141-run → ISO 时间 */
function timeFromDir(dir: string): string {
  const m = basename(dir).match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  return m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`).toISOString() : new Date(0).toISOString();
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function runInfo(dir: string): Promise<RunInfo> {
  let raw: any = {};
  try {
    raw = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  } catch {}
  return {
    dir,
    raw,
    success: String(raw.stopReason ?? "").startsWith("成功"),
    startedAt: raw.startedAt ?? timeFromDir(dir),
    shotWidth: raw.shot?.width ?? null,
  };
}

// ───────────────────────────── 汇总 ─────────────────────────────

/**
 * 回放选中的局，生成知识；返回每局走过的界面流程（给 AI 总结路线用）。
 * writeBack：老存档缺的画面指纹、截图尺寸算出来后写回 json，以后不再需要截图。
 */
async function aggregate(
  k: Knowledge,
  runs: RunInfo[],
  shot: { width: number; height: number },
  writeBack: boolean,
): Promise<string[]> {
  const shotWidth = shot.width;
  const paths: string[] = [];
  for (const run of runs) {
    const files = (await readdir(run.dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
    const hadShot = run.shotWidth !== null;
    let prev: { screen: string; type: string; x: number | null; y: number | null; target: string; big: boolean } | null = null;
    const path: string[] = [];
    let n = 0;
    for (const f of files) {
      const j = JSON.parse(await readFile(join(run.dir, f), "utf8"));
      // 系统跳过的已知加载画面：仍然记一次"在加载画面上等待"，否则只用新存档生成时加载画面会丢掉
      if (j.auto === "loading" && j.hash && j.match?.name) {
        const name = k.learnScreen(j.hash, j.match.name, "loading", "wait");
        if (path.at(-1) !== `${name}（等待）`) path.push(`${name}（等待）`);
        prev = null;
        n += 1;
        continue;
      }
      // 补上老存档没有的字段，按当前格式校验；系统步、AI 失败的步跳过，前后不算一次跳转
      const parsed = j.decision ? StepSchema.safeParse({ prevExpectMet: "unknown", ...j.decision.step }) : null;
      if (!parsed?.success) {
        prev = null;
        continue;
      }
      const st = parsed.data;
      // 老存档没有指纹和截图尺寸：从截图算出来，补进 json，存档后就不再需要截图
      if (!j.hash || !run.shotWidth) {
        const png = await readFile(join(run.dir, f.replace(".json", ".png")));
        if (!j.hash) {
          j.hash = await dhash(png);
          if (writeBack) await writeFile(join(run.dir, f), JSON.stringify(j, null, 2));
        }
        run.shotWidth ??= (await sharp(png).metadata()).width ?? shotWidth;
      }
      const hash: string = j.hash;
      const width = run.shotWidth;
      // 早期的局 scale 不同（截图 375 宽）：坐标换算到现在的截图尺寸
      const px = (v: number | null) => (v === null ? null : Math.round((v * shotWidth) / width!));

      const screen = k.learnScreen(hash, st.screen.name, st.screen.type, st.action.type);
      if (prev) {
        const ok = st.prevExpectMet === "yes" || (st.prevExpectMet === "unknown" && prev.big);
        k.recordTransition(prev.screen, prev, screen, ok);
      }
      for (const m of st.memoryWrites) {
        if (m.scope !== "subgoal") k.addFact(m.scope, m.scope === "fact" ? m.key : null, m.text, screen, run.startedAt);
      }
      const big = (j.diff ?? 0) >= BIG_CHANGE || String(j.result ?? "").includes("大幅变化");
      prev = { screen, type: st.action.type, x: px(st.action.x), y: px(st.action.y), target: st.action.target, big };
      path.push(`${screen}（${st.action.type} ${st.action.target}）`);
      n += 1;
    }
    if (writeBack && !hadShot && run.shotWidth) {
      const width = run.shotWidth;
      run.raw.shot = { width, height: Math.round((width * shot.height) / shot.width) };
      await writeFile(join(run.dir, "run.json"), JSON.stringify(run.raw, null, 2));
    }
    paths.push(path.join(" → "));
    console.log(`  ${basename(run.dir)}：${n} 步${run.success ? "" : "（未成功）"}`);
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

// ───────────────────────────── 先跑新局 ─────────────────────────────

/** 逐局调用 main.ts（每局一个子进程、一个新账号），某局异常也继续 */
async function playRuns(configPath: string, n: number, extra: string[]): Promise<void> {
  for (let i = 1; i <= n; i++) {
    console.log(`\n━━ 跑第 ${i}/${n} 局 ━━`);
    const code = await new Promise<number | null>((done) => {
      const child = spawn("npx", ["tsx", join(AGENT_DIR, "src/main.ts"), configPath, "--for-knowledge", ...extra], {
        cwd: AGENT_DIR,
        stdio: "inherit",
      });
      child.on("close", done);
    });
    if (code !== 0) console.log(`第 ${i} 局异常退出（退出码 ${code}），继续下一局`);
  }
  console.log("\n━━ 跑局结束，开始生成知识 ━━\n");
}

// ───────────────────────────── 主流程 ─────────────────────────────

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      since: { type: "string" },
      play: { type: "string" },
      "max-steps": { type: "string" },
      "max-cost": { type: "string" },
      "include-failed": { type: "boolean", default: false },
      fresh: { type: "boolean", default: false },
      reset: { type: "boolean", default: false },
      "no-ai": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const [configPath] = positionals;
  if (!configPath) {
    console.error(
      "用法：npx tsx src/build-knowledge.ts <goal.yaml> [--play N [--fresh | --reset]] [--since YYYYMMDD] [--include-failed] [--no-ai] [--dry-run]",
    );
    process.exit(1);
  }
  const config = await loadConfig(configPath);
  const s = config.browser.scale;
  const shot = { width: config.browser.viewport.width * s, height: config.browser.viewport.height * s };
  const dir = join(AGENT_DIR, "knowledge", config.appId);

  const runsDir = join(dir, "runs");
  const listRuns = async () =>
    (await readdir(runsDir).catch(() => [] as string[])).filter((d) => d.endsWith("-run")).sort();

  // 0. 先跑新局
  if ((values.fresh || values.reset) && !values.play) {
    console.error("--fresh、--reset 要和 --play 一起用");
    process.exit(1);
  }
  const onlyNew = values.fresh || values.reset;
  const before = new Set(await listRuns());
  if (values.play) {
    const n = Number(values.play);
    if (!Number.isInteger(n) || n < 1) throw new Error("--play 要给一个正整数");
    const extra = [
      ...(values["max-steps"] ? ["--max-steps", values["max-steps"]] : []),
      ...(values["max-cost"] ? ["--max-cost", values["max-cost"]] : []),
    ];
    await playRuns(configPath, n, extra);
  }

  // --reset：新局至少一局成功，才删旧局
  if (values.reset) {
    const fresh = (await listRuns()).filter((d) => !before.has(d));
    const ok = (await Promise.all(fresh.map((d) => runInfo(join(runsDir, d))))).filter((r) => r.success).length;
    if (!ok) {
      console.error(`--reset：新跑的 ${fresh.length} 局都没有成功，不删旧局、不生成知识，现有知识保持不变`);
      process.exit(1);
    }
    if (values["dry-run"]) {
      console.log(`--reset（dry-run）：新局成功 ${ok}/${fresh.length}，正式运行时会删掉 ${before.size} 局旧局`);
    } else {
      for (const d of before) await rm(join(runsDir, d), { recursive: true, force: true });
      console.log(`--reset：新局成功 ${ok}/${fresh.length}，已删掉 ${before.size} 局旧局：${[...before].join("、") || "（无）"}`);
    }
  }

  // 1. 选局：只用 knowledge/<appId>/runs/ 下的局；--fresh / --reset 时只用这次新跑的
  const names = (await listRuns()).filter((d) => !onlyNew || !before.has(d));
  if (onlyNew) console.log(`只用这次新跑的 ${names.length} 局`);
  const infos = await Promise.all(names.map((d) => runInfo(join(runsDir, d))));
  const runs = infos.filter(
    (r) => (values["include-failed"] || r.success) && (!values.since || basename(r.dir) >= values.since),
  );
  const skipped = infos.length - runs.length;
  console.log(`appId ${config.appId}：选中 ${runs.length} 局${skipped ? `，跳过 ${skipped} 局（未成功或早于 --since）` : ""}`);
  if (!runs.length) {
    console.error(`没有可用的局：先用 --play N 跑几局（会存到 ${runsDir}）`);
    process.exit(1);
  }

  // 2. 汇总
  const k = await Knowledge.load(dir, shot, true);
  const paths = await aggregate(k, runs, shot, !values["dry-run"]);
  console.log(`汇总：界面 ${k.screens.length}、跳转 ${k.transitions.length}、经验 ${k.facts.length}`);

  // 3. AI 整理
  let curatedBy: string | null = null;
  if (!values["no-ai"]) {
    const cfg: Config = structuredClone(config);
    cfg.model.effort = "medium";
    const backend = makeBackend(cfg);
    const { $schema: _, ...schema } = z.toJSONSchema(CurateSchema);
    console.log(`\nAI 整理（${cfg.model.name}）…`);
    const r = await backend.call({ system: CURATE_SYSTEM, text: curateInput(config, k, paths), png: null, schema });
    const parsed = CurateSchema.safeParse(r.output);
    if (!parsed.success) {
      console.error(`AI 输出格式不对，跳过整理：${parsed.error.message.slice(0, 300)}`);
    } else {
      applyCuration(k, parsed.data);
      curatedBy = cfg.model.name;
    }
    console.log(`  用时 ${(r.ms / 1000).toFixed(1)}s，等价 $${r.usage.costUsd.toFixed(4)}`);
  }

  // 4. 对比、写入
  const old = await Knowledge.load(dir, shot);
  printDiff(old, k);
  if (values["dry-run"]) {
    console.log("\n--dry-run：没有写文件");
    return;
  }
  const version = timestamp();
  await k.save({
    appId: config.appId,
    version,
    builtAt: new Date().toISOString(),
    sources: runs.map((r) => basename(r.dir)),
    curatedBy,
    counts: { screens: k.screens.length, transitions: k.transitions.length, facts: k.facts.length, routes: k.routes.length },
  });
  console.log(`\n已写入 ${dir}（版本 ${version}）。确认无误后提交到 git 即发布；有问题用 git 回退。`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
