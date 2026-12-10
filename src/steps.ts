/**
 * 接入一款游戏的步骤，编号和 docs/add-game.md 一致。
 *
 * 每一步一个子命令（npm run g -- <命令>，见 cli.ts），产出管理页面总览里的几列：
 * 总览的表头按步骤分组，每组下面是这一步产出的列。命令、表头、文档都以这张表为准。
 * 第 1 步（准备）、第 3 步（查攻略，已并入第 2 步的 new）、第 7 步（审核配置建议）、第 9 步（提交）不产出列，不在表里。
 * 不单独摸底：训练第一轮的探索就是 AI 不回放、自己玩。
 */

/** 谁来产出：ai AI 自动；prog 程序自动（不调用 AI）；mix AI 提建议、人审核；human 要人做 */
export type Who = "ai" | "prog" | "mix" | "human";

export interface Column {
  /** 和 admin/status.ts 的 checklist key 一致；game、goal 是总览的行头 */
  key: string;
  name: string;
  who: Who;
  /** 数据从哪来 */
  src: string;
}

export interface Command {
  /** 子命令名：npm run g -- <name> */
  name: string;
  /** 参数写法 */
  usage: string;
  /** 实际运行的脚本和固定参数（相对仓库根目录），后面接用户给的参数；null：还没实现 */
  run: string[] | null;
}

export interface Step {
  /** docs/add-game.md 的第几步 */
  doc: number;
  name: string;
  /** null：没有命令，人来做 */
  command: Command | null;
  note: string;
  columns: Column[];
}

export const STEPS: Step[] = [
  {
    doc: 2,
    name: "自动配置",
    command: { name: "new", usage: "<app> [--force]", run: ["src/new-game.ts"] },
    note: "人给游戏 ID；程序打开游戏测横竖屏，AI 联网查官网、攻略，生成初版 games/<app>.yaml 和 hints.md（提示都标「未验证」）",
    columns: [
      { key: "game", name: "游戏", who: "mix", src: "games/<app>.yaml" },
      { key: "goal", name: "目标", who: "mix", src: "yaml 的 goals（来自 games/_template.yaml）" },
    ],
  },
  {
    doc: 4,
    name: "人示范",
    command: { name: "demo", usage: "<app> <goal> [--port 8130]", run: ["src/demo.ts"] },
    note: "人用新账号在录制页上玩一遍，系统转发并录下每个动作；录完自动做演示后学习（第 5 步）",
    columns: [{ key: "demo", name: "人类演示", who: "human", src: "runs/<app>/<goal>/demos/" }],
  },
  {
    doc: 5,
    name: "演示后学习",
    command: { name: "learn", usage: "<app> <goal> [--force]", run: ["src/learn-demo.ts"] },
    note: "demo 录完自动跑：AI 给演示逐帧补标注，核对、补充 games/<app>.hints.md，生成初版知识",
    columns: [{ key: "hints", name: "提示", who: "mix", src: "games/<app>.hints.md" }],
  },
  {
    doc: 6,
    name: "训练",
    command: { name: "train", usage: "<app> <goal> [--rounds 3] [--budget 30] [--fresh]", run: ["src/train/control.ts"] },
    note: "探索（第一轮就是 AI 自己玩，相当于摸底）→ 提炼知识 → 自测，反复几轮，最后验证；知识在 knowledge/<app>/，提交",
    columns: [
      { key: "train", name: "训练", who: "ai", src: "runs/<app>/<goal>/train/<时间>/control.json" },
      { key: "memory", name: "界面库/跳转图/经验", who: "ai", src: "knowledge/<app>/ screens · transitions · facts · manifest .json" },
      { key: "route", name: "通关路线", who: "ai", src: "knowledge/<app>/<goal>/route.json" },
      { key: "replay", name: "回放脚本", who: "prog", src: "knowledge/<app>/<goal>/replay.json" },
      { key: "status", name: "步骤标签", who: "prog", src: "knowledge/<app>/<goal>/status.json" },
    ],
  },
  {
    doc: 8,
    name: "验证",
    command: { name: "verify", usage: "<app> <goal> [--runs 3]", run: ["src/train/verify.ts"] },
    note: "用当前知识跑 N 局，全部完成才算通过，是上线依据",
    columns: [{ key: "verify", name: "验证", who: "ai", src: "knowledge/<app>/<goal>/verify.json" }],
  },
  {
    doc: 10,
    name: "线上回归",
    command: { name: "regress", usage: "<app> <goal> [--runs 3]", run: ["src/train/verify.ts", "--regress"] },
    note: "上线后反复跑，确认目标仍然能完成；只留记录和报告，不改任何东西",
    columns: [{ key: "regress", name: "在跑", who: "ai", src: "runs/<app>/<goal>/regress/" }],
  },
];

/** 不属于某一步、但常用的命令 */
export const TOOLS: Command[] = [
  { name: "check", usage: "", run: ["src/check-games.ts"] },
  { name: "run", usage: "<app> <goal>", run: ["src/main.ts"] },
  { name: "knowledge", usage: "<app> [--replay-only | --suggest-only]", run: ["src/build-knowledge.ts"] },
];

export const TOOL_TEXT: Record<string, string> = {
  check: "检查所有游戏的配置（改了 yaml、hints.md 之后）",
  run: "正式跑一局（有回放脚本就回放）",
  knowledge: "不跑局，用现有的局重新生成知识",
};
