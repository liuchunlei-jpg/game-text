/**
 * 用历史存档初始化跨局知识：按时间顺序回放 sessions/*-run 里每一步的截图和决策，
 * 学界面库、跳转图和经验，写到 knowledge/<game>/。不调用 AI，不开浏览器。
 *
 * 用法：
 *   npx tsx src/seed-knowledge.ts goals/arifure-mvp.yaml [run 目录...] [--append]
 *
 *   不给 run 目录就用 sessions/ 下所有 *-run；默认从空白开始重建，--append 则在已有知识上追加。
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { loadConfig } from "./config.js";
import { dhash } from "./hash.js";
import { Knowledge } from "./memory/knowledge.js";
import { StepSchema } from "./schema.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");
const BIG_CHANGE = 0.3;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { append: { type: "boolean", default: false } },
  });
  const [configPath, ...dirs] = positionals;
  if (!configPath) {
    console.error("用法：npx tsx src/seed-knowledge.ts <goal.yaml> [run 目录...] [--append]");
    process.exit(1);
  }
  const config = await loadConfig(configPath);
  const s = config.browser.scale;
  const dir = join(AGENT_DIR, "knowledge", config.game);
  const shotWidth = config.browser.viewport.width * s;
  const k = await Knowledge.load(dir, { width: shotWidth, height: config.browser.viewport.height * s }, !values.append);

  const sessions = join(AGENT_DIR, "sessions");
  const runs = dirs.length
    ? dirs.map((d) => resolve(d))
    : (await readdir(sessions)).filter((d) => d.endsWith("-run")).sort().map((d) => join(sessions, d));

  let frames = 0;
  for (const run of runs) {
    const files = (await readdir(run)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
    let prev: { screen: string; type: string; x: number | null; y: number | null; target: string; big: boolean } | null = null;
    let n = 0;
    for (const f of files) {
      const j = JSON.parse(await readFile(join(run, f), "utf8"));
      // 补上老存档没有的字段，按当前格式校验
      const parsed = j.decision ? StepSchema.safeParse({ prevExpectMet: "unknown", ...j.decision.step }) : null;
      if (!parsed?.success) {
        prev = null; // 系统步或失败步：前后不算一次跳转
        continue;
      }
      const st = parsed.data;
      const png = await readFile(join(run, f.replace(".json", ".png")));
      const hash = await dhash(png);
      // 早期的局 scale 不同（截图 375 宽）：坐标换算到现在的截图尺寸
      const { width = shotWidth } = await sharp(png).metadata();
      const k2 = shotWidth / width;
      const px = (v: number | null) => (v === null ? null : Math.round(v * k2));
      const screen = k.learnScreen(hash, st.screen.name, st.screen.type, st.action.type);
      if (prev) {
        const ok = st.prevExpectMet === "yes" || (st.prevExpectMet === "unknown" && prev.big);
        k.recordTransition(prev.screen, prev, screen, ok);
      }
      for (const m of st.memoryWrites) {
        if (m.scope !== "subgoal") k.addFact(m.scope, m.scope === "fact" ? m.key : null, m.text, screen);
      }
      const big = (j.diff ?? 0) >= BIG_CHANGE || String(j.result ?? "").includes("大幅变化");
      prev = { screen, type: st.action.type, x: px(st.action.x), y: px(st.action.y), target: st.action.target, big };
      n += 1;
    }
    frames += n;
    console.log(`${basename(run)}：${n} 帧`);
  }

  await k.save();
  console.log(`\n共 ${frames} 帧 → ${dir}`);
  console.log(`界面 ${k.screens.length} 个、跳转 ${k.transitions.length} 条、经验 ${k.facts.length} 条\n`);
  for (const e of k.screens.sort((a, b) => b.seen - a.seen)) {
    const acts = Object.entries(e.actions).map(([a, c]) => `${a}×${c}`).join(" ");
    console.log(`[${e.type}] ${e.name} 见过 ${e.seen} 次，指纹 ${e.hashes.length} 个｜${acts}${e.aliases.length ? `｜别名：${e.aliases.join("、")}` : ""}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
