/**
 * 给人类演示补标注（由 learn-demo.ts 调用）：AI 逐帧看人的操作，补上和 AI 跑局一样的决策（decision.step），
 * 之后生成知识、引导图标、回放脚本的画面规则、配置建议都把演示当成一局普通的成功局来用，不用再特殊处理。
 *
 * 每帧一次 AI 调用（用游戏配置里的模型），各帧互不依赖，CONCURRENCY 帧同时标：
 *   给 AI：左图 = 人按下那一刻的画面（NNNN.mark.png，红色十字是人点的位置）；右图 = 人下一次操作前看到的画面（缩小一半）；
 *          人做了什么动作、按之前停了多久、画面变了多少、期间的平台上报；知识库里已有的界面名
 *   AI 给：只给生成知识用得上的——界面名和类型、引导标识的框、点的是什么、为什么、预期、看右图判断起作用没有、经验。
 *          可交互元素、画面数值、整帧描述这些跑局时才要的不让 AI 写（输出少一大半，快得多），存档里填空值
 * 动作本身用人做的，不让 AI 改。
 * 全部标完后：
 *   - 统一界面名（只发文字，一次调用）：各帧看不到彼此起的名字，同一个界面常有几种叫法、类型也不一样（BLIND BOX 标出了 5 种），
 *     按时间线归成组，同组用同一个名字和类型。失败就保留原名，生成知识时的 AI 整理还会再合并一次
 *   - 按顺序串：上一帧"起作用没有"写成这一帧的 prevExpectMet（和 AI 跑局的含义一样）
 *
 * 写回 NNNN.json：decision（{ step, usage, ms, attempts, annotated }）；record 的 screen、screenType、target、expect、expectMet。
 * 只加字段、填空字段，人录下的动作、指纹、上报不动。已经标过的帧跳过（force 重标）；每帧标完就写，中断了下次接着标。
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { makeBackend, type Backend } from "./brain.js";
import { describeAction, scaleAction, type Action } from "./browser.js";
import { stepConfig, type Config } from "./config.js";
import { StepSchema, type Step } from "./schema.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- 存档 JSON 按可选字段读 */
type Json = any;

/** 同时标几帧 */
const CONCURRENCY = 6;
/** 左右两张图之间的间隔（像素） */
const GAP = 16;

const AnnotateSchema = z.object({
  screen: StepSchema.shape.screen,
  guide: StepSchema.shape.guide,
  action: z.object({
    target: z.string().describe("人点的是什么（左图红色十字处的元素）"),
    reason: z.string().describe("人为什么这么做，一句话"),
    expect: z.string().describe("这么做之后应该看到什么，一句话；以后 AI 用它判断动作有没有生效"),
  }),
  outcome: z.object({
    met: z.enum(["yes", "no", "unknown"]).describe("对照右图：这个动作起作用了没有；没有右图或看不出来填 unknown"),
    what: z.string().describe("右图里实际发生了什么，一句话"),
  }),
  memoryWrites: StepSchema.shape.memoryWrites,
});
type Annotation = z.infer<typeof AnnotateSchema>;

function system(config: Config, W: number, H: number): string {
  return `你在给一局人类演示做标注。一个会玩的人玩了一款日文手机网页游戏，程序录下了他每一次操作；以后有一个 AI 要学着自己玩这款游戏，
你的标注会变成它的知识：界面叫什么、在这里该做什么、做了之后会怎样、新手引导标识长什么样。

## 每次你会收到
- 一张图：左边是人按下那一刻看到的画面（${W}×${H} 像素），上面红色十字是人点的位置；右边（缩小一半）是人下一次操作前看到的画面，也就是这次操作之后的结果。最后一个动作没有右图。
- 文字：游戏目标、人做的动作（坐标是左图的像素坐标）、按下之前停了多久、之后画面变了多少、期间的平台上报、已有的界面名。

## 怎么标（简短，每项一句话）
- 人的操作就是正确的做法：解释他为什么这么做，不要评价对错，也不要改动作。
- screen.name：和 [已有界面名] 是同一个界面就沿用那个名字；否则起一个能概括这个场景的名字，比如「主城」「剧情对话」「新手引导-点击建造」。有引导手指、弹窗的和没有的算不同界面。
- guide：左图上有新手引导的手指、波纹圈、高亮框、箭头时，框出**引导标识本身**（不是它指的按钮），框要紧贴标识，坐标是左图的像素坐标，原点在左上角。没有就填 null。
- 截图里叠着平台浮层：右侧边缘的 Q 版小人是平台助手，不是游戏内容，不是引导标识。
- outcome：对照右图判断这个动作起作用没有，写下实际发生了什么。
- memoryWrites 只写以后的对局也用得上的新发现，大多数帧没有，给空数组：fact 是跨界面的规律（key 用简短的英文主题词）；screen 是只对当前界面有用的经验（key 填 null）；不要写 subgoal。
  值得写的例子：按下前停了很久（在等动画、倒计时）；画面变化小但其实已经成功了，成功的标志是什么。
- 文字说明用中文；界面上的文字保留日文原文。只输出要求的 JSON。
${config.hints ? `\n## 这款游戏的提示（可能有错，和画面冲突时以画面为准）\n${config.hints}` : ""}`;
}

function actionText(a: Action, idleMs: number, diff: number | null, events: string[]): string {
  const desc: Record<string, string> = {
    click: "点击",
    repeat: "在同一位置连点（录下的是其中一下）",
    press: `长按 ${"ms" in a ? a.ms : "?"} 毫秒`,
    drag: "拖动",
    key: "按键",
  };
  return [
    `人做的动作：${describeAction(a)}（${desc[a.type] ?? a.type}）`,
    `按下前停了 ${(idleMs / 1000).toFixed(1)} 秒`,
    diff === null ? "" : `之后画面变化 ${(diff * 100).toFixed(1)}%`,
    events.length ? `期间的平台上报：${events.join("、")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 左图 + 缩小一半的右图拼成一张 */
async function pairImage(left: string, right: string | null, W: number, H: number): Promise<Buffer> {
  const l = await readFile(left);
  if (!right) return l;
  const r = await sharp(right).resize({ width: Math.round(W / 2) }).png().toBuffer();
  return sharp({ create: { width: W + GAP + Math.round(W / 2), height: H, channels: 3, background: "#808080" } })
    .composite([
      { input: l, left: 0, top: 0 },
      { input: r, left: W + GAP, top: 0 },
    ])
    .png()
    .toBuffer();
}

export interface AnnotateResult {
  frames: number;
  annotated: number;
  skipped: number;
  failed: number;
  costUsd: number;
  /** 墙上时间（秒） */
  seconds: number;
}

const UnifySchema = z.object({
  screens: z
    .array(
      z.object({
        name: z.string().describe("统一后的界面名：沿用组里最清楚的一个"),
        type: StepSchema.shape.screen.shape.type,
        frames: z.array(z.number()).describe("属于这个界面的帧号"),
      }),
    )
    .describe("每个界面一组，每一帧必须恰好出现在一组里"),
});

const UNIFY_SYSTEM = `下面是一局人类演示的标注时间线，每帧的界面名是分开标的，同一个界面常常起了不同的名字、标了不同的类型。
请把它们统一：同一个界面 = 玩家看到的是同一个场景，而且该做的操作一样。只是叫法不同、括号里的补充说明不同、对话内容不同，都算同一个；
有引导手指的和没有的、弹窗和弹窗下面的场景，算不同界面。同一个界面的帧用同一个名字和同一个类型（type 取最贴切的一个）。
名字用组里最清楚的一个，不要新编。拿不准就不合并。每一帧必须恰好出现在一组里。只输出要求的 JSON。`;

/** 统一界面名（只发文字，一次调用）：并行标的各帧看不到彼此的名字，同一个界面常有几种叫法、类型也不一样 */
async function unifyNames(dir: string, files: string[], config: Config, backend: Backend): Promise<number> {
  const frames: { n: number; path: string; j: Json }[] = [];
  for (const f of files) {
    const j: Json = JSON.parse(await readFile(join(dir, f), "utf8"));
    if (isAnnotated(j)) frames.push({ n: Number(f.slice(0, 4)), path: join(dir, f), j });
  }
  if (frames.length < 2) return 0;
  const lines = frames.map(({ n, j }) => {
    const st: Step = j.decision.step;
    return `#${n} ${st.screen.name}（${st.screen.type}） | ${st.action.target} | ${j.decision.annotated.outcome ?? ""}`;
  });
  const { $schema: _, ...schema } = z.toJSONSchema(UnifySchema);
  try {
    const r = await backend.call({ system: UNIFY_SYSTEM, text: `[时间线]（#帧号 界面名（类型） | 人点的 | 之后发生了什么）\n${lines.join("\n")}`, png: null, schema });
    const p = UnifySchema.safeParse(r.output);
    const all = new Set(frames.map((f) => f.n));
    const seen = frames.length && p.success ? p.data.screens.flatMap((s) => s.frames) : [];
    const why = !p.success
      ? `格式不对：${p.error.message.slice(0, 200)}`
      : seen.length !== all.size || new Set(seen).size !== all.size || seen.some((n) => !all.has(n))
        ? "帧没有恰好分到一组里"
        : "";
    if (why) {
      console.log(`  统一界面名失败，保留各帧原来的名字：${why}`);
      return r.usage.costUsd;
    }
    const byFrame = new Map(p.data!.screens.flatMap((s) => s.frames.map((n) => [n, s] as const)));
    const before = new Set(frames.map((f) => f.j.decision.step.screen.name)).size;
    let changed = 0;
    for (const f of frames) {
      const s = byFrame.get(f.n)!;
      const st: Step = f.j.decision.step;
      if (st.screen.name === s.name && st.screen.type === s.type) continue;
      st.screen = { name: s.name, type: s.type };
      f.j.record = { ...f.j.record, screen: s.name, screenType: s.type };
      await writeFile(f.path, JSON.stringify(f.j, null, 2));
      changed += 1;
    }
    console.log(`  统一界面名：${before} → ${p.data!.screens.length} 个界面，改了 ${changed} 帧（${(r.ms / 1000).toFixed(1)}s）`);
    return r.usage.costUsd;
  } catch (err) {
    console.log(`  统一界面名失败，保留各帧原来的名字：${(err as Error).message.slice(0, 200)}`);
    return 0;
  }
}

/** 已经标过的帧 */
export const isAnnotated = (j: Json) => !!j.decision?.annotated;

/** 给一局演示补标注；knownScreens 是知识库里已有的界面名（让 AI 沿用） */
export async function annotateRun(dir: string, config: Config, opts: { force?: boolean; knownScreens?: string[]; backend?: Backend } = {}): Promise<AnnotateResult> {
  const started = Date.now();
  const run: Json = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  const scale = config.browser.scale;
  const W = run.shot?.width ?? config.browser.viewport.width * scale;
  const H = run.shot?.height ?? config.browser.viewport.height * scale;
  const files = (await readdir(dir)).filter((f) => /^\d{4}\.json$/.test(f)).sort();
  const backend = opts.backend ?? makeBackend(config);
  const res: AnnotateResult = { frames: files.length, annotated: 0, skipped: 0, failed: 0, costUsd: 0, seconds: 0 };
  const known = opts.knownScreens ?? [];
  const { $schema: _, ...schema } = z.toJSONSchema(AnnotateSchema);

  const one = async (i: number) => {
    const f = files[i];
    const path = join(dir, f);
    const j: Json = JSON.parse(await readFile(path, "utf8"));
    const n = f.slice(0, 4);
    if (!opts.force && isAnnotated(j)) {
      res.skipped += 1;
      return;
    }
    const cfg = stepConfig(config, Math.max(0, config.steps.findIndex((s) => s.id === j.goalStep)));
    const shown = scaleAction(j.action as Action, scale);
    const nextPng = i + 1 < files.length ? join(dir, files[i + 1].replace(".json", ".png")) : null;
    const right = nextPng && existsSync(nextPng) ? nextPng : null;
    const left = existsSync(join(dir, `${n}.mark.png`)) ? join(dir, `${n}.mark.png`) : join(dir, `${n}.png`);
    const png = await pairImage(left, right, W, H);
    const text = [
      `[目标]\n${cfg.goal.trim()}`,
      `[这一帧] 第 ${i + 1}/${files.length} 个动作\n${actionText(shown, j.idleMs ?? 0, typeof j.diff === "number" ? j.diff : null, j.record?.events ?? [])}`,
      known.length ? `[已有界面名]\n${known.join("、")}` : "",
      right ? "" : "（这是最后一个动作，没有右图）",
    ]
      .filter(Boolean)
      .join("\n\n");

    let a: Annotation | null = null;
    let usage = null;
    let ms = 0;
    let attempts = 0;
    let error = "";
    while (!a && attempts < 2) {
      attempts += 1;
      try {
        const r = await backend.call({ system: system(cfg, W, H), text, png, schema });
        res.costUsd += r.usage.costUsd;
        usage = r.usage;
        ms += r.ms;
        const p = AnnotateSchema.safeParse(r.output);
        if (p.success) a = p.data;
        else error = `格式不对：${p.error.message.slice(0, 200)}`;
      } catch (err) {
        error = (err as Error).message.slice(0, 200);
      }
    }
    if (!a) {
      console.log(`  #${n} 标注失败：${error}`);
      res.failed += 1;
      return;
    }

    // 动作用人做的（截图坐标）；AI 只给说明。跑局才用的字段填空值，存档的格式和 AI 跑的局一样
    const act: Step["action"] = {
      type: shown.type,
      x: "x" in shown ? shown.x : null,
      y: "y" in shown ? shown.y : null,
      toX: shown.type === "drag" ? shown.toX : null,
      toY: shown.type === "drag" ? shown.toY : null,
      ms: shown.type === "press" ? shown.ms : null,
      key: shown.type === "key" ? shown.key : null,
      ...a.action,
    };
    const step = StepSchema.parse({
      screen: a.screen,
      summary: a.outcome.what,
      prevExpectMet: "unknown", // 全部标完再串
      dialogText: null,
      elements: [],
      guide: a.guide,
      stats: { level: null, stamina: null, other: [] },
      progress: "",
      action: act,
      memoryWrites: a.memoryWrites.filter((m) => m.scope !== "subgoal"),
    });
    j.decision = {
      step,
      usage,
      ms,
      attempts,
      annotated: { backend: backend.name, model: config.model.name, at: new Date().toISOString(), met: a.outcome.met, outcome: a.outcome.what },
    };
    j.record = {
      ...j.record,
      screen: step.screen.name,
      screenType: step.screen.type,
      target: step.action.target,
      expect: step.action.expect,
      expectMet: a.outcome.met,
    };
    await writeFile(path, JSON.stringify(j, null, 2));
    res.annotated += 1;
    const met = { yes: "✓", no: "✗", unknown: "?" }[a.outcome.met];
    console.log(
      `  #${n} [${step.screen.type}] ${step.screen.name} | ${describeAction(shown)} ${step.action.target} | ${met} ${a.outcome.what}` +
        `${step.guide ? ` | 引导 ${step.guide.kind}` : ""} | ${(ms / 1000).toFixed(1)}s（${res.annotated + res.failed + res.skipped}/${files.length}）`,
    );
  };

  // 并发标：CONCURRENCY 个 worker 依次领帧
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, files.length) }, async () => {
      while (next < files.length) await one(next++);
    }),
  );

  if (res.annotated) res.costUsd += await unifyNames(dir, files, config, backend);

  // 按顺序串：上一帧起作用没有 → 这一帧的 prevExpectMet
  let prevMet: Step["prevExpectMet"] = "unknown";
  for (const f of files) {
    const path = join(dir, f);
    const j: Json = JSON.parse(await readFile(path, "utf8"));
    if (!isAnnotated(j)) {
      prevMet = "unknown";
      continue;
    }
    if (j.decision.step.prevExpectMet !== prevMet) {
      j.decision.step.prevExpectMet = prevMet;
      await writeFile(path, JSON.stringify(j, null, 2));
    }
    prevMet = j.decision.annotated.met ?? "unknown";
  }
  res.seconds = Math.round((Date.now() - started) / 1000);
  return res;
}
