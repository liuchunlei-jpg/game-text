/**
 * 检查所有游戏配置（games/*.yaml 和对应的 games/*.hints.md）、编辑器用的 games/schema.json 是不是最新的，
 * 以及游戏脚本 autoscripts/<appId>/<goalId>/script.ts 的写法在不在白名单内（src/script/source.ts）。
 *
 * 用法：
 *   npm run g -- check             检查；有错误或 schema.json 过期时退出码为 1
 *   npm run schema                 重新生成 games/schema.json（改了 config.ts 里的 schema 之后运行）
 *
 * 错误：yaml 语法、不认识的键、类型不对、appId 和文件名不一致、目标展开失败；hints.md 的小节不是已有的目标或步骤、提示写在小节外；
 *       有 hints.md 却没有对应的 yaml；games/_common.hints.md（所有游戏共用的提示）的小节不是模板（_template.yaml）里的目标或步骤。
 * 警告（不影响退出码）：写了和默认值相同的项，可以删掉。
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { LineCounter, parseDocument } from "yaml";
import { DEFAULTS, EMPTY_HINTS, GAMES_DIR, gameJsonSchema, goalConfig, parseCommonHints, parseGame, stepConfig } from "./config.js";
import { AUTOSCRIPTS_DIR, commonHintsPath, gameHintsPath, gameTemplatePath } from "./paths.js";
import { scriptPath } from "./script/load.js";
import { checkScriptSource } from "./script/source.js";

const SCHEMA_FILE = join(GAMES_DIR, "schema.json");

/** 写了和默认值相同的项：返回「行号 路径 = 值」 */
function defaultWarnings(text: string, file: string): string[] {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const raw = doc.toJS() ?? {};
  const out: string[] = [];
  const check = (path: (string | number)[], value: unknown, def: unknown) => {
    if (value === undefined || JSON.stringify(value) !== JSON.stringify(def)) return;
    const node = doc.getIn(path, true) as { range?: number[] } | undefined;
    const line = node?.range ? `:${lineCounter.linePos(node.range[0]).line}` : "";
    out.push(`${file}${line} ${path.join(".")} = ${JSON.stringify(value)}：和默认值相同，可以不写`);
  };
  const each = (path: (string | number)[], obj: unknown, defs: Record<string, unknown>) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, d] of Object.entries(defs)) check([...path, k], (obj as Record<string, unknown>)[k], d);
  };
  each(["model"], raw.model, DEFAULTS.model);
  each(["browser"], raw.browser, DEFAULTS.browser);
  for (const [goalId, goal] of Object.entries<any>(raw.goals ?? {})) {
    each(["goals", goalId], goal, DEFAULTS.goal);
    each(["goals", goalId, "limits"], goal?.limits, DEFAULTS.limits);
    (goal?.steps ?? []).forEach((st: unknown, i: number) => each(["goals", goalId, "steps", i], st, DEFAULTS.step));
  }
  return out;
}

async function main() {
  const write = process.argv.includes("--write-schema");
  const schemaText = JSON.stringify(gameJsonSchema(), null, 2) + "\n";
  if (write) {
    await writeFile(SCHEMA_FILE, schemaText);
    console.log(`已生成 games/schema.json`);
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const all = await readdir(GAMES_DIR);
  const files = all.filter((f) => f.endsWith(".yaml") && !f.startsWith("_")).sort();
  for (const f of all.filter((x) => x.endsWith(".hints.md") && x !== basename(commonHintsPath))) {
    if (!files.includes(f.replace(/\.hints\.md$/, ".yaml"))) errors.push(`games/${f}：没有对应的 ${f.replace(/\.hints\.md$/, ".yaml")}`);
  }
  // 所有游戏共用的提示：小节按模板的目标、步骤校验
  let common = EMPTY_HINTS;
  if (existsSync(commonHintsPath)) {
    const c = parseCommonHints(await readFile(commonHintsPath, "utf8"), await readFile(gameTemplatePath, "utf8"));
    errors.push(...c.errors);
    common = c.hints;
    const n = [c.hints.game, ...Object.values(c.hints.goals), ...Object.values(c.hints.steps)].join("\n").split("\n").filter((l) => l.startsWith("- ")).length;
    if (!c.errors.length) console.log(`✓ games/${basename(commonHintsPath)}：共用提示 ${n} 条`);
  }
  for (const f of files) {
    const file = `games/${f}`;
    const text = await readFile(join(GAMES_DIR, f), "utf8");
    const hintsPath = gameHintsPath(f.replace(/\.yaml$/, ""));
    const hints = existsSync(hintsPath) ? await readFile(hintsPath, "utf8") : null;
    const { game, errors: errs } = parseGame(text, file, hints);
    if (!game) {
      errors.push(...errs);
      continue;
    }
    const appId = f.replace(/\.yaml$/, "");
    if (game.appId !== appId) errors.push(`${file} appId 是 ${game.appId}，和文件名不一致`);
    let steps = 0;
    for (const goalId of Object.keys(game.goals)) {
      try {
        const base = goalConfig(game, goalId, common);
        base.steps.forEach((_, i) => stepConfig(base, i));
        steps += base.steps.length;
      } catch (err) {
        errors.push(`${file} goals.${goalId}：展开失败：${(err as Error).message}`);
      }
    }
    warnings.push(...defaultWarnings(text, file));
    const hintCount = [game.hints, ...Object.values(game.goals).flatMap((g) => [g.hints, ...(g.steps ?? []).map((s) => s.hints)])]
      .join("\n")
      .split("\n")
      .filter((l) => l.startsWith("- ")).length;
    console.log(`✓ ${file}：${Object.keys(game.goals).length} 个目标，共 ${steps} 步；提示 ${hints === null ? "（没有 hints.md）" : `${hintCount} 条`}`);
  }

  let scripts = 0;
  for (const app of existsSync(AUTOSCRIPTS_DIR) ? (await readdir(AUTOSCRIPTS_DIR)).sort() : []) {
    const appDir = join(AUTOSCRIPTS_DIR, app);
    const goals = await readdir(appDir).catch(() => [] as string[]);
    for (const goal of goals.sort()) {
      // 游戏脚本 script.ts：按白名单检查写法（src/script/source.ts），不执行
      const scriptFile = scriptPath(join(appDir, goal));
      if (existsSync(scriptFile)) {
        scripts += 1;
        const relScript = `autoscripts/${app}/${goal}/script.ts`;
        const c = checkScriptSource(await readFile(scriptFile, "utf8"), relScript);
        errors.push(...c.errors);
        if (!c.errors.length) console.log(`✓ ${relScript}：写法在白名单内`);
      }
    }
  }

  if (!write) {
    const current = await readFile(SCHEMA_FILE, "utf8").catch(() => "");
    if (current !== schemaText) errors.push("games/schema.json 不是最新的：运行 npm run schema");
  }

  for (const w of warnings) console.log(`⚠ ${w}`);
  for (const e of errors) console.log(`✗ ${e}`);
  console.log(`\n${files.length} 个配置，${scripts} 份游戏脚本，${errors.length} 个错误，${warnings.length} 个警告`);
  process.exit(errors.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
