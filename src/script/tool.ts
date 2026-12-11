/**
 * 画面模板的工具：从录像截图里截模板、在录像上标定阈值。写游戏脚本（autoscripts/<appId>/<goalId>/script.ts）时用。
 *
 * 用法：
 *   npm run g -- template crop <app> <name> <截图.png> <x> <y> <w> <h> [--threshold 20] [--region x,y,w,h] [--click x,y] [--note 说明]
 *       截一块存成 autoscripts/<app>/templates/<name>.png，写进 templates.json（同名覆盖）。坐标是截图像素
 *   npm run g -- template scan <app> <局的目录或截图>... [--names a,b]
 *       每一帧每个模板最像的一处的像素差（✓ 表示不超过阈值），最后按模板汇总：在哪些帧认出来、认出来的最大差、没认出来的最小差。
 *       挑阈值：在该认出的帧都认出、不该认出的帧都认不出
 *   npm run g -- template scan <app> --expect <plan.json> [--names a,b]
 *       按 plan.json（每帧属于哪个画面、每个画面上看得到哪些模板）检查：每个模板漏认、错认了哪些帧，阈值可以取多少
 *   npm run g -- template find <app> <截图.png> [--names a,b]
 *       一张截图上每个模板所有找到的位置
 *   npm run g -- template dry <app> <goal> <局的目录>... [--step 步骤id] [--tolerance 60] [--plan plan.json | --no-plan] [--json]
 *       空跑游戏脚本：把录像的帧按顺序当成画面喂给脚本，逐帧和录像里实际的动作比，最后给出对上了几帧（换帧规则见 check.ts dry）。
 *       有 autoscripts/<app>/<goal>/plan.json 时按它判：人多做的帧不算、"点哪里都行"的区域、"等着就行"的画面
 *       不开浏览器、不调用 AI。画面不会因为脚本的动作而变，所以只能看"每个画面脚本认成什么、打算点哪里"，不能证明能走通
 *   npm run g -- template prepare <局的目录>
 *       整理录像给模型读：<局的目录>/author/ 下的 timeline.md（每帧一行）和缩略图拼图 sheet-NN.png（src/author/prepare.ts）
 *   npm run g -- template grid <截图.png>... [--every 100]
 *       截图加坐标网格，存到截图所在目录的 author/grid-NNNN.png：读坐标、框模板用
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { grid, prepare } from "../author/prepare.js";
import { autoScriptDir, ROOT_DIR } from "../paths.js";
import { dry, formatDry, formatScanExpect, readPlan, runFrames, scanExpect } from "./check.js";
import { readTemplatesFile, Templates, templatesDir, type TemplateDef, type TemplatesFile } from "./templates.js";

const nums = (s: string | undefined, n: number, what: string): number[] | undefined => {
  if (s === undefined) return undefined;
  const v = s.split(",").map(Number);
  if (v.length !== n || v.some((x) => !Number.isFinite(x))) throw new Error(`--${what} 要 ${n} 个数，用逗号隔开：${s}`);
  return v;
};

async function crop(args: string[], opts: Record<string, string | undefined>) {
  const [app, name, png, ...box] = args;
  const [x, y, w, h] = box.map(Number);
  if (!app || !name || !png || [x, y, w, h].some((v) => !Number.isFinite(v))) throw new Error("用法：template crop <app> <name> <截图.png> <x> <y> <w> <h>");
  const dir = templatesDir(autoScriptDir(app));
  await mkdir(dir, { recursive: true });
  const meta = await sharp(png).metadata();
  const file: TemplatesFile = (await readTemplatesFile(dir)) ?? { screenWidth: meta.width ?? 750, templates: [] };
  if (meta.width !== file.screenWidth) throw new Error(`截图宽 ${meta.width}，模板按 ${file.screenWidth} 存，先缩放截图`);
  await sharp(png).extract({ left: x, top: y, width: w, height: h }).png().toFile(join(dir, `${name}.png`));
  const old = file.templates.find((t) => t.name === name);
  const region = nums(opts.region, 4, "region") as TemplateDef["region"];
  const click = nums(opts.click, 2, "click");
  const def: TemplateDef = {
    name,
    file: `${name}.png`,
    threshold: opts.threshold !== undefined ? Number(opts.threshold) : (old?.threshold ?? 20),
    ...(region ? { region } : old?.region ? { region: old.region } : {}),
    ...(click ? { click: { x: click[0], y: click[1] } } : old?.click ? { click: old.click } : {}),
    ...(opts.note ? { note: opts.note } : old?.note ? { note: old.note } : {}),
    source: { png: relative(ROOT_DIR, resolve(png)), box: [x, y, w, h] },
  };
  file.templates = [...file.templates.filter((t) => t.name !== name), def];
  await writeFile(join(dir, "templates.json"), JSON.stringify(file, null, 1));
  console.log(`已写入 ${relative(ROOT_DIR, join(dir, def.file))}（${w}×${h}，阈值 ${def.threshold}）`);
}

async function scan(args: string[], opts: Record<string, string | undefined>) {
  const [app, ...paths] = args;
  if (app && opts.expect) {
    const r = await scanExpect(app, await readPlan(opts.expect), opts.names?.split(","));
    console.log(formatScanExpect(r));
    return;
  }
  if (!app || !paths.length) throw new Error("用法：template scan <app> <局的目录或截图>... 或 template scan <app> --expect <plan.json>");
  const t = await Templates.load(templatesDir(autoScriptDir(app)));
  const names = opts.names ? opts.names.split(",") : t.names;
  const frames = (await runFrames(paths)).map((f) => f.png);
  const sum = new Map<string, { hit: string[]; maxHit: number; minMiss: number; minMissAt: string }>();
  for (const n of names) sum.set(n, { hit: [], maxHit: 0, minMiss: Infinity, minMissAt: "" });
  for (const f of frames) {
    const img = await t.image(await sharp(f).png().toBuffer());
    const tag = `${basename(join(f, ".."))}/${basename(f, ".png")}`;
    const cells: string[] = [];
    for (const n of names) {
      const best = t.search(img, n, { threshold: Infinity })[0];
      const lim = t.def(n).threshold;
      const s = sum.get(n)!;
      if (!best) {
        cells.push(`${n}=-`);
        continue;
      }
      const ok = best.diff <= lim;
      if (ok) {
        s.hit.push(tag);
        s.maxHit = Math.max(s.maxHit, best.diff);
      } else if (best.diff < s.minMiss) {
        s.minMiss = best.diff;
        s.minMissAt = `${tag}@${best.cx},${best.cy}`;
      }
      cells.push(`${n}=${best.diff}${ok ? `✓(${best.cx},${best.cy})` : ""}`);
    }
    img.delete();
    console.log(`${tag}  ${cells.join("  ")}`);
  }
  console.log("\n汇总（认出 = 像素差不超过阈值）：");
  for (const [n, s] of sum) {
    console.log(
      `  ${n}（阈值 ${t.def(n).threshold}）：认出 ${s.hit.length} 帧，最大差 ${s.maxHit}；没认出的最小差 ${Number.isFinite(s.minMiss) ? `${s.minMiss}（${s.minMissAt}）` : "-"}` +
        (s.hit.length ? `\n    ${s.hit.join(" ")}` : ""),
    );
  }
}

async function find(args: string[], opts: Record<string, string | undefined>) {
  const [app, png] = args;
  if (!app || !png) throw new Error("用法：template find <app> <截图.png>");
  const t = await Templates.load(templatesDir(autoScriptDir(app)));
  const img = await t.image(await sharp(png).png().toBuffer());
  for (const n of opts.names ? opts.names.split(",") : t.names) {
    const hits = t.search(img, n, { all: true });
    console.log(`${n}：${hits.length ? hits.map((h) => `(${h.cx},${h.cy}) 差 ${h.diff}`).join("  ") : "没有"}`);
  }
  img.delete();
}

async function dryCmd(args: string[], opts: Record<string, string | boolean | undefined>) {
  const [app, goal, ...dirs] = args;
  if (!app || !goal || !dirs.length) throw new Error("用法：template dry <app> <goal> <局的目录>... [--step 步骤id] [--tolerance 60] [--json]");
  const json = opts.json === true;
  const r = await dry(app, goal, dirs, {
    step: opts.step as string | undefined,
    tolerance: opts.tolerance !== undefined ? Number(opts.tolerance) : undefined,
    plan: opts["no-plan"] ? null : (opts.plan as string | undefined),
    log: json ? undefined : (line) => console.log(line),
  });
  console.log(json ? JSON.stringify(r, null, 1) : `\n${formatDry(r)}`);
}

async function gridCmd(args: string[], opts: Record<string, string | undefined>) {
  if (!args.length) throw new Error("用法：template grid <截图.png>... [--every 100]");
  for (const png of args) console.log(relative(ROOT_DIR, await grid(png, opts.every ? Number(opts.every) : undefined)));
}

async function prepareCmd(args: string[]) {
  const [dir] = args;
  if (!dir) throw new Error("用法：template prepare <局的目录>");
  const r = await prepare(dir);
  console.log(`${r.frames} 帧 → ${relative(ROOT_DIR, r.timeline)}、${r.sheets.length} 张拼图（${r.sheets.map((f) => basename(f)).join(" ")}）`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      threshold: { type: "string" },
      region: { type: "string" },
      click: { type: "string" },
      note: { type: "string" },
      names: { type: "string" },
      step: { type: "string" },
      expect: { type: "string" },
      tolerance: { type: "string" },
      json: { type: "boolean" },
      every: { type: "string" },
      plan: { type: "string" },
      "no-plan": { type: "boolean" },
    },
  });
  const [cmd, ...rest] = positionals;
  const cmds = { crop, scan, find, dry: dryCmd, prepare: prepareCmd, grid: gridCmd } as Record<string, (a: string[], o: Record<string, any>) => Promise<void>>;
  const run = cmds[cmd];
  if (!run) {
    console.error("用法：template crop|scan|find|dry|prepare|grid …（见 src/script/tool.ts 开头）");
    process.exit(1);
  }
  await run(rest, values);
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : `出错：${String(err)}（opencv 的异常是数字）`);
  if (err instanceof Error && !(err.message.startsWith("用法"))) console.error(err.stack);
  process.exit(1);
});
