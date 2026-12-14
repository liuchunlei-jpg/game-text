/**
 * train 的用例：跑局里 AI 动手后画面确实变了的帧，存成截图 + 期望动作。
 *
 * 为什么：修完漏洞不能只看“演示没退步”，还要看“这个画面现在脚本接不接得住”。
 * 用例存在 autoscripts/<app>/<goal>/cases.json + cases/<id>.jpg（提交），和脚本一起走。
 * 修之前先跑一遍，知道哪些用例本来就过；修完要求这个洞的用例通过、以前通过的用例不退步。
 */
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { goalScriptDir, autoScriptDir } from "../paths.js";
import { Templates, templatesDir } from "../script/templates.js";
import type { Hole } from "./holes.js";

const Box = z.tuple([z.number(), z.number(), z.number(), z.number()]);

export const CaseSchema = z.object({
  /** 稳定 id：<局目录名>-<帧号> */
  id: z.string(),
  goalStep: z.string(),
  /** 相对目标目录的截图，比如 cases/xxx.jpg */
  image: z.string(),
  /** 期望：点这个区域（截图像素），或者只等着；loose：等价选项（盲盒、技能卡），不限具体位置 */
  expect: z.union([
    z.object({ kind: z.literal("tap"), box: Box, loose: z.boolean().optional() }),
    z.object({ kind: z.literal("wait") }),
  ]),
  /** 来源：局目录名/帧号 */
  source: z.string(),
  /** AI 当时为什么交给 AI（里面的规则名），用来和“点不动”的洞关联 */
  rule: z.string().optional(),
  /** 画面名，给人看 */
  note: z.string().optional(),
});
export type Case = z.infer<typeof CaseSchema>;

const CasesFile = z.object({ cases: z.array(CaseSchema) }).strict();
const casesJson = (app: string, goal: string) => join(goalScriptDir(app, goal), "cases.json");

export async function readCases(app: string, goal: string): Promise<Case[]> {
  try {
    const r = CasesFile.safeParse(JSON.parse(await readFile(casesJson(app, goal), "utf8")));
    if (!r.success) throw new Error(`${casesJson(app, goal)} 格式不对：${z.prettifyError(r.error)}`);
    return r.data.cases;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function writeCases(app: string, goal: string, cases: Case[]): Promise<void> {
  await writeFile(casesJson(app, goal), JSON.stringify({ cases }, null, 1) + "\n");
}

/** 画面变化低于它算“没变”（和 src/main.ts 的 NO_CHANGE 一致） */
const NO_CHANGE = 0.03;
/** 点击的期望区域：AI 点的位置往外放宽这么多像素（盲盒、技能卡这类等价选项也能过） */
const TAP_TOLERANCE = 120;

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/**
 * 这一下点击的期望区域：看 AI 点中的位置落在哪个模板命中里（取面积最小的），
 * 再把同一模板在这一帧上的所有命中并起来——盲盒、技能卡这种“点哪个都行”的等价选项也能过。
 * 没落在任何模板里就退回 AI 点周围 ±TAP_TOLERANCE。
 */
async function tapBox(app: string, png: string, x: number, y: number): Promise<[number, number, number, number]> {
  try {
    const t = await Templates.load(templatesDir(autoScriptDir(app)));
    const img = await t.image(await sharp(png).png().toBuffer());
    try {
      let best: { name: string; area: number } | null = null;
      for (const name of t.names) {
        for (const h of t.search(img, name, { all: true })) {
          if (x < h.x || x > h.x + h.w || y < h.y || y > h.y + h.h) continue;
          const area = h.w * h.h;
          if (!best || area < best.area) best = { name, area };
        }
      }
      if (!best) return [x - TAP_TOLERANCE, y - TAP_TOLERANCE, TAP_TOLERANCE * 2, TAP_TOLERANCE * 2];
      const hits = t.search(img, best.name, { all: true });
      const x1 = Math.min(...hits.map((h) => h.x)) - 10;
      const y1 = Math.min(...hits.map((h) => h.y)) - 10;
      const x2 = Math.max(...hits.map((h) => h.x + h.w)) + 10;
      const y2 = Math.max(...hits.map((h) => h.y + h.h)) + 10;
      return [x1, y1, x2 - x1, y2 - y1];
    } finally {
      img.delete();
    }
  } catch {
    return [x - TAP_TOLERANCE, y - TAP_TOLERANCE, TAP_TOLERANCE * 2, TAP_TOLERANCE * 2];
  }
}

/**
 * 从这一轮的局里收集用例：AI 动手后画面确实变了的帧。
 * 只收点击/连点/长按（记期望区域）和等待（记“等着”）；拖动/按键暂不收。
 * 同一帧已有用例就跳过。返回新增条数。
 */
export async function collectCases(app: string, goal: string, runDirs: string[]): Promise<number> {
  const cases = await readCases(app, goal);
  const ids = new Set(cases.map((c) => c.id));
  const dir = join(goalScriptDir(app, goal), "cases");
  let added = 0;
  for (const runDir of runDirs) {
    const runName = basename(runDir);
    for (const f of (await readdir(runDir).catch(() => [] as string[])).filter((x) => /^\d{4}\.json$/.test(x))) {
      let j: Record<string, any> | null = null;
      try {
        j = JSON.parse(await readFile(join(runDir, f), "utf8"));
      } catch {
        continue;
      }
      if (!j) continue;
      const a = j.decision?.step?.action;
      if (!a || typeof j.diff !== "number" || j.diff < NO_CHANGE) continue;
      const num = f.slice(0, 4);
      const id = `${runName}-${num}`;
      if (ids.has(id)) continue;
      const png = join(runDir, `${num}.png`);
      if (!(await exists(png))) continue;

      let expect: Case["expect"];
      if (a.type === "wait") expect = { kind: "wait" };
      else if (["click", "repeat", "press"].includes(a.type) && typeof a.x === "number" && typeof a.y === "number") {
        // 盲盒、技能卡这类“点哪个都行”的，只要求认出画面并动手，不限定具体点哪
        const loose = /盲盒|BLIND\s*BOX|ボックス|盒子|卡片|任意|哪[张个]/i.test(`${a.target ?? ""} ${a.reason ?? ""} ${j.decision?.step?.screen?.name ?? ""}`);
        expect = { kind: "tap", box: await tapBox(app, png, a.x, a.y), ...(loose ? { loose: true } : {}) };
      } else continue;

      await mkdir(dir, { recursive: true });
      const image = `cases/${id}.jpg`;
      await sharp(png).jpeg({ quality: 80 }).toFile(join(goalScriptDir(app, goal), image));
      const rule = /按规则「(.+?)」/.exec(j.why ?? "")?.[1];
      cases.push({
        id,
        goalStep: j.goalStep ?? goal,
        image,
        expect,
        source: `${runName}/${num}`,
        ...(rule ? { rule } : {}),
        note: j.decision?.step?.screen?.name,
      });
      ids.add(id);
      added += 1;
    }
  }
  if (added) await writeCases(app, goal, cases);
  return added;
}

/**
 * 认得慢的洞：漏认的帧存成用例，期望点在这个模板的框里（往外放 10 像素）。
 * 修好（加了 alts）之后这些帧就该由这条规则接住。同一帧已有用例就跳过。返回新增条数。
 */
export async function collectSlowCases(app: string, goal: string, holes: Hole[]): Promise<number> {
  const cases = await readCases(app, goal);
  const ids = new Set(cases.map((c) => c.id));
  const dir = join(goalScriptDir(app, goal), "cases");
  let added = 0;
  for (const h of holes) {
    if (!h.slow) continue;
    for (const m of h.slow.misses) {
      const [runName, num] = m.ref.split("/");
      const id = `${runName}-${num}`;
      if (ids.has(id) || !(await exists(m.png))) continue;
      let goalStep = goal;
      try {
        goalStep = JSON.parse(await readFile(m.png.replace(/\.png$/, ".json"), "utf8")).goalStep ?? goal;
      } catch {
        // 没有帧记录：按目标名
      }
      await mkdir(dir, { recursive: true });
      const image = `cases/${id}.jpg`;
      await sharp(m.png).jpeg({ quality: 80 }).toFile(join(goalScriptDir(app, goal), image));
      const [x, y, w, hh] = m.box;
      cases.push({
        id,
        goalStep,
        image,
        expect: { kind: "tap", box: [x - 10, y - 10, w + 20, hh + 20] },
        source: m.ref,
        ...(h.rule ? { rule: h.rule } : {}),
        note: `${h.slow.template} 漏认（差 ${m.diff}，阈值 ${h.slow.threshold}）`,
      });
      ids.add(id);
      added += 1;
    }
  }
  if (added) await writeCases(app, goal, cases);
  return added;
}
