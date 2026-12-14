/**
 * author：从一局演示写出初版自动脚本（docs/auto-onboarding.md）。程序控制流程，模型分三段干活，每段由程序验收：
 *
 *   0. 整理（程序）：<演示>/author/ 下的 timeline.md、缩略图拼图
 *   1. 读局 plan       → autoscripts/<app>/<goal>/plan.md、plan.json        验收：每个有动作的帧都归好了
 *   2. 截模板 templates → autoscripts/<app>/templates/、plan.json 的 templates  验收：scan --expect 没有漏认错认
 *   3. 写规则 rules    → autoscripts/<app>/<goal>/script.ts                   验收：类型检查、空跑对上率 ≥ --pass
 *
 * 每段一次新的对话，段之间只靠文件交接；验收不过就把结果交回模型接着改（最多 3 次）。
 * 调用模型用 Messages API（src/llm/，LLM_BACKEND=anthropic|deepseek），会话记录在 runs/<app>/<goal>/author/<时间>/。
 *
 * 用法：
 *   npm run g -- author <app> <goal> [--demo <局的目录>] [--from plan|templates|rules] [--to plan|templates|rules]
 *                                    [--force] [--max-cost 5] [--max-turns 60] [--pass 0.9] [--whole] [--parallel 6]
 *   --demo       依据的演示，默认 runs/<app>/<goal>/demos/ 下最新的、有帧的一局
 *   --from/--to  只跑其中几段（比如 plan.md 人改过了，--from templates 接着做）
 *   --force      已有 plan.json / script.ts 时照样重写（默认不覆盖）
 *   --max-cost   每段的花费上限（美元），--max-turns 每段最多几次请求
 *   --whole      截模板不按画面拆开，整段一个对话（默认拆开：每个画面一个小对话，--parallel 个同时跑，默认 6）
 */
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import sharp from "sharp";
import { loadConfig } from "../config.js";
import { llmFromEnv, type Usage } from "../llm/client.js";
import { image, runAgent, text, type RunResult } from "../llm/loop.js";
import { goalScriptDir, ROOT_DIR, runsDir } from "../paths.js";
import { runFrames } from "../script/check.js";
import { scriptPath } from "../script/load.js";
import { checkPlan, checkRules, checkTemplates } from "./checks.js";
import { prepare } from "./prepare.js";
import { planPrompt, rulesPrompt, templatesPrompt } from "./prompts.js";
import { splitTemplates } from "./split.js";
import { planPath, planTools, ruleTools, templateList, templateTools, type AuthorCtx } from "./tools.js";

const STAGES = ["plan", "templates", "rules"] as const;
type Stage = (typeof STAGES)[number];
const STAGE_TEXT: Record<Stage, string> = { plan: "读局", templates: "截模板", rules: "写规则" };

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** runs/<app>/<goal>/demos/ 下最新的、有帧的一局 */
async function latestDemo(app: string, goal: string): Promise<string> {
  const root = runsDir(app, goal, "demos");
  const dirs = (await readdir(root).catch(() => [])).sort().reverse();
  for (const d of dirs) if ((await runFrames([join(root, d)]).catch(() => [])).some((f) => f.action)) return join(root, d);
  throw new Error(`没有 ${app} ${goal} 的演示（${relative(ROOT_DIR, root)}），先 npm run g -- demo ${app} ${goal}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      demo: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      force: { type: "boolean", default: false },
      "max-cost": { type: "string", default: "5" },
      "max-turns": { type: "string", default: "60" },
      pass: { type: "string", default: "0.9" },
      whole: { type: "boolean", default: false },
      parallel: { type: "string", default: "6" },
    },
  });
  const [app, goal] = positionals;
  if (!app || !goal) {
    console.error(
      "用法：npm run g -- author <app> <goal> [--demo <局的目录>] [--from plan|templates|rules] [--to plan|templates|rules] [--force] [--max-cost 5] [--max-turns 60] [--pass 0.9]",
    );
    process.exit(1);
  }
  const from = (values.from ?? "plan") as Stage;
  const to = (values.to ?? "rules") as Stage;
  if (!STAGES.includes(from) || !STAGES.includes(to) || STAGES.indexOf(from) > STAGES.indexOf(to)) throw new Error(`--from / --to 只能是 ${STAGES.join("、")}，而且 from 不能在 to 后面`);
  const stages = STAGES.slice(STAGES.indexOf(from), STAGES.indexOf(to) + 1);
  const maxCost = Number(values["max-cost"]);
  const maxTurns = Number(values["max-turns"]);
  const pass = Number(values.pass);

  const config = await loadConfig(app, goal);
  const c: AuthorCtx = { app, goal, demoDir: values.demo ? resolve(values.demo) : await latestDemo(app, goal) };
  const script = scriptPath(goalScriptDir(app, goal));

  // 不覆盖已有的（除非 --force），也不在缺前一段的产出时开始
  if (stages.includes("plan") && (await exists(planPath(c))) && !values.force)
    throw new Error(`已经有 ${relative(ROOT_DIR, planPath(c))}；要重写加 --force，要接着做用 --from templates`);
  if (!stages.includes("plan") && !(await exists(planPath(c)))) throw new Error(`还没有 ${relative(ROOT_DIR, planPath(c))}，先跑读局（--from plan）`);
  if (stages.includes("rules") && (await exists(script)) && !values.force)
    throw new Error(`已经有 ${relative(ROOT_DIR, script)}；要重写加 --force（旧脚本会被覆盖，git 可以找回）`);

  const llm = llmFromEnv();
  const outDir = join(runsDir(app, goal, "author"), timestamp());
  await mkdir(outDir, { recursive: true });
  console.log(`author ${app} ${goal}：依据 ${relative(ROOT_DIR, c.demoDir)}，模型 ${llm.backend}/${llm.model}（effort ${llm.effort}），每段上限 $${maxCost}、${maxTurns} 轮`);
  console.log(`会话记录：${relative(ROOT_DIR, outDir)}/`);

  const prep = await prepare(c.demoDir);
  console.log(`整理演示：${prep.frames} 帧、${prep.sheets.length} 张拼图`);

  const results: { stage: Stage; result: RunResult }[] = [];
  const summary = async () =>
    writeFile(
      join(outDir, "summary.json"),
      JSON.stringify(
        {
          app,
          goal,
          demo: relative(ROOT_DIR, c.demoDir),
          backend: llm.backend,
          model: llm.model,
          effort: llm.effort,
          stages: results.map(({ stage, result: r }) => ({ stage, ok: r.ok, reason: r.reason, turns: r.turns, usage: r.usage, check: r.check, finalText: r.finalText })),
          costUsd: total().costUsd,
        },
        null,
        1,
      ),
    );
  const total = (): Usage =>
    results.reduce(
      (t, { result: r }) => ({
        inputTokens: t.inputTokens + r.usage.inputTokens,
        outputTokens: t.outputTokens + r.usage.outputTokens,
        cacheReadTokens: t.cacheReadTokens + r.usage.cacheReadTokens,
        cacheWriteTokens: t.cacheWriteTokens + r.usage.cacheWriteTokens,
        costUsd: t.costUsd + r.usage.costUsd,
      }),
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
    );

  for (const [i, stage] of stages.entries()) {
    console.log(`\n━━ 第 ${STAGES.indexOf(stage) + 1} 段：${STAGE_TEXT[stage]} ━━`);
    const common = { llm, maxTurns, maxCostUsd: maxCost, transcript: join(outDir, `${i + 1}-${stage}.json`) };
    let result: RunResult;
    if (stage === "plan") {
      // 开头就给时间线和全部拼图，省掉一轮
      const prompt: BetaContentBlockParam[] = [text(`演示 ${relative(ROOT_DIR, c.demoDir)} 的时间线：\n\n${await readText(prep.timeline)}`)];
      for (const [k, s] of prep.sheets.entries()) prompt.push(text(`拼图 ${k + 1}`), image(await sharp(s).jpeg({ quality: 82 }).toBuffer(), "image/jpeg"));
      prompt.push(text("请读局，写 plan。"));
      result = await runAgent({ ...common, system: await planPrompt(config), prompt, tools: planTools(c), check: () => checkPlan(c) });
    } else if (stage === "templates") {
      const prompt = `第 1 段写好的 plan：\n\nplan.md：\n${await readText(join(goalScriptDir(app, goal), "plan.md"))}\n\nplan.json：\n${await readText(planPath(c))}\n\n时间线：\n${await readText(prep.timeline)}\n\n这款游戏已有的模板（list_templates 的结果，不用再查）：\n${await templateList(app)}\n\n请截模板。`;
      result = values.whole
        ? await runAgent({ ...common, system: await templatesPrompt(config), prompt, tools: templateTools(c), check: () => checkTemplates(c) })
        : await splitTemplates({ c, config, llm, maxCostUsd: maxCost, maxTurns, parallel: Number(values.parallel), transcriptPrefix: join(outDir, `${i + 1}-templates`) });
    } else {
      const prompt = `plan.md：\n${await readText(join(goalScriptDir(app, goal), "plan.md"))}\n\nplan.json（已填好模板）：\n${await readText(planPath(c))}\n\n时间线：\n${await readText(prep.timeline)}\n\n已有的模板（list_templates 的结果，不用再查）：\n${await templateList(app)}\n\n请写规则表。`;
      result = await runAgent({ ...common, system: await rulesPrompt(config, pass), prompt, tools: ruleTools(c), check: () => checkRules(c, pass) });
    }
    results.push({ stage, result });
    await summary();
    if (!result.ok) {
      console.log(`\n第 ${STAGES.indexOf(stage) + 1} 段没完成：${result.reason}。产出留在 autoscripts/${app}/，人看过后可以 --from ${stage} 接着做`);
      break;
    }
  }

  const t = total();
  const ok = results.length === stages.length && results.every((r) => r.result.ok);
  console.log(
    `\n${ok ? "完成" : "没完成"}：${results.map(({ stage, result: r }) => `${STAGE_TEXT[stage]} ${r.ok ? "✓" : "✗"}（${r.turns} 轮，$${r.usage.costUsd.toFixed(2)}）`).join("、")}；` +
      `共 $${t.costUsd.toFixed(2)}，输入 ${t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens}（缓存读 ${t.cacheReadTokens}）/ 输出 ${t.outputTokens} tokens`,
  );
  if (ok && stages.includes("rules")) console.log(`下一步：看 git diff autoscripts/${app}/，然后 npm run g -- play ${app} ${goal} 真跑`);
  process.exit(ok ? 0 : 1);
}

const readText = (p: string) => readFile(p, "utf8");

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
