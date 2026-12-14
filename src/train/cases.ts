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
  /**
   * 期望：点这个区域（截图像素），或者只等着；loose：等价选项（盲盒、技能卡），不限具体位置。
   * avoid：别点这个区域——真跑时脚本点了这里画面没反应（「点了没反应」的洞）；点别处、或者认出画面后等着都行。
   * 等着（wait、avoid 里的等）都要有规则认出这一帧：认不出的画面真跑时不动几秒就交给 AI。
   */
  expect: z.union([
    z.object({ kind: z.literal("tap"), box: Box, loose: z.boolean().optional() }),
    z.object({ kind: z.literal("wait") }),
    z.object({ kind: z.literal("avoid"), box: Box }),
  ]),
  /** 来源：局目录名/帧号 */
  source: z.string(),
  /** AI 当时为什么交给 AI（里面的规则名），用来和“点不动”的洞关联 */
  rule: z.string().optional(),
  /** 画面名，给人看 */
  note: z.string().optional(),
  /** 这一帧当时的脚本状态（规则表的 s）：复查时从它开跑；老的用例没有，从初始状态开跑 */
  state: z.record(z.string(), z.unknown()).optional(),
  /**
   * 修漏洞的模型认为这条期望不对（AI 当时点错了）：验收、预检都不再用它，等人确认。
   * 人看过后：同意就把这条用例删掉，不同意就去掉这个字段。
   */
  disputed: z.object({ reason: z.string(), at: z.string() }).optional(),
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

/** 期望的文字说明（给模型和日志看） */
export function expectText(c: Case): string {
  if (c.expect.kind === "wait") return "认出画面、等着，不点";
  if (c.expect.kind === "avoid")
    return `别点 [${c.expect.box.map((n) => Math.round(n)).join(", ")}]（x, y, 宽, 高）里（真跑时点这里没反应）；点别处、或认出画面后等着都行`;
  if (c.expect.loose) return "动手点就行（等价选项，不限位置）";
  return `点在 [${c.expect.box.map((n) => Math.round(n)).join(", ")}]（x, y, 宽, 高）里`;
}

/** 把一条用例标成有争议（见 CaseSchema.disputed）；没有这条用例返回 false */
export async function disputeCase(app: string, goal: string, id: string, reason: string): Promise<boolean> {
  const cases = await readCases(app, goal);
  const c = cases.find((x) => x.id === id);
  if (!c) return false;
  c.disputed = { reason, at: new Date().toISOString() };
  await writeCases(app, goal, cases);
  return true;
}

/**
 * AI 这一步是不是真的起了作用。AI 的操作要当成用例的期望，光看“画面变了”不够：点错了画面也会变，动画自己也在变。
 * - 这一步前后画面都在动（main.ts 的结果里写着没法判断）：不算
 * - 下一步还是 AI：看它对这一步的判断（prevExpectMet），只有 yes 才算
 * - 下一步是脚本、引导接手了，或者这是最后一步：没有别的依据，按画面变了算
 */
async function aiStepWorked(runDir: string, num: string, j: Record<string, any>): Promise<boolean> {
  if (typeof j.result === "string" && j.result.includes("没法从画面判断")) return false;
  const nextFile = join(runDir, `${String(Number(num) + 1).padStart(4, "0")}.json`);
  let next: Record<string, any> | null = null;
  try {
    next = JSON.parse(await readFile(nextFile, "utf8"));
  } catch {
    // 没有下一步
  }
  const met: unknown = next?.decision?.step?.prevExpectMet;
  return typeof met === "string" ? met === "yes" : true;
}

/**
 * 从这一轮的局里收集用例：AI 动手后确实起了作用的帧（画面变了，而且 aiStepWorked）。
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
      if (!(await aiStepWorked(runDir, num, j))) continue;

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
        ...(j.scriptState && typeof j.scriptState === "object" ? { state: j.scriptState } : {}),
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
      let state: Record<string, unknown> | undefined;
      try {
        const fj = JSON.parse(await readFile(m.png.replace(/\.png$/, ".json"), "utf8"));
        goalStep = fj.goalStep ?? goal;
        if (fj.script?.state && typeof fj.script.state === "object") state = fj.script.state;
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
        ...(state ? { state } : {}),
      });
      ids.add(id);
      added += 1;
    }
  }
  if (added) await writeCases(app, goal, cases);
  return added;
}

/**
 * 点了没反应的洞：脚本点了、画面没反应的帧存成用例，期望「别点这里」（点的那块往外放 10 像素）。
 * 没有它，这种洞的验收只剩 AI 帧上的用例，和真正点不动的帧无关，怎么改都“通过”，下一轮照样出现。
 * 同一帧已有用例就跳过。返回新增条数。
 */
export async function collectNoChangeCases(app: string, goal: string, holes: Hole[]): Promise<number> {
  const cases = await readCases(app, goal);
  const ids = new Set(cases.map((c) => c.id));
  const dir = join(goalScriptDir(app, goal), "cases");
  let added = 0;
  for (const h of holes) {
    if (h.kind !== "no-change") continue;
    for (const f of h.frames) {
      const [runName, num] = f.ref.split("/");
      const id = `${runName}-${num}`;
      if (ids.has(id) || !(await exists(f.png))) continue;
      let fj: Record<string, any>;
      try {
        fj = JSON.parse(await readFile(f.png.replace(/\.png$/, ".json"), "utf8"));
      } catch {
        continue;
      }
      const r = fj.script?.region ?? fj.script?.box;
      if (!Array.isArray(r) || r.length !== 4 || !r.every((n: unknown) => typeof n === "number")) continue;
      const [x, y, w, hh] = r as number[];
      await mkdir(dir, { recursive: true });
      const image = `cases/${id}.jpg`;
      await sharp(f.png).jpeg({ quality: 80 }).toFile(join(goalScriptDir(app, goal), image));
      const state = fj.script?.state;
      cases.push({
        id,
        goalStep: fj.goalStep ?? goal,
        image,
        expect: { kind: "avoid", box: [x - 10, y - 10, w + 20, hh + 20] },
        source: f.ref,
        ...(h.rule ? { rule: h.rule } : {}),
        note: `规则「${h.rule ?? fj.script?.rule ?? "?"}」点了 ${fj.script?.label ?? "这里"}，画面没反应`,
        ...(state && typeof state === "object" ? { state } : {}),
      });
      ids.add(id);
      added += 1;
    }
  }
  if (added) await writeCases(app, goal, cases);
  return added;
}
