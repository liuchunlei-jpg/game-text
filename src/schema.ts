import { z } from "zod";

/** 模型每一步返回的结构：这一帧的文字描述 + 下一步动作 + 要写入记忆的新发现。 */
export const StepSchema = z.object({
  screen: z.object({
    name: z.string().describe('界面名，如 "主城" "战斗" "剧情对话" "新手引导-点击箭头"'),
    type: z.enum(["main", "battle", "story", "tutorial", "popup", "loading", "gacha", "shop", "platform", "other"]),
  }),
  summary: z.string().describe("一两句话描述这一帧"),
  prevExpectMet: z
    .enum(["yes", "no", "unknown"])
    .describe("[最近几步] 最后一条 AI 操作的「预期」在这一帧是否达成；没有上一步或无法判断填 unknown"),
  dialogText: z.string().nullable().describe("对话框或引导提示的日文原文，没有则为 null"),
  elements: z
    .array(
      z.object({
        label: z.string().describe("尽量保留日文原文，括号里附中文"),
        kind: z.enum(["action", "nav", "close", "tutorial_arrow", "dialog", "other"]),
        x: z.number().describe("元素中心在截图上的 x 像素"),
        y: z.number().describe("元素中心在截图上的 y 像素"),
        state: z.enum(["enabled", "disabled", "badge", "highlighted"]),
      }),
    )
    .describe("可交互元素"),
  guide: z
    .object({
      kind: z.enum(["hand", "ring", "arrow", "highlight", "other"]).describe("hand 手指，ring 波纹圈/光圈，arrow 箭头，highlight 高亮框/聚光"),
      x: z.number().describe("引导标识本身外框的左上角 x（截图像素）"),
      y: z.number().describe("外框左上角 y"),
      w: z.number().describe("外框宽"),
      h: z.number().describe("外框高"),
    })
    .nullable()
    .describe("画面上新手引导标识本身（手指图标、波纹圈等，不是它指的按钮）的外框，紧贴标识；没有引导标识填 null"),
  stats: z.object({
    level: z.number().nullable().describe("画面上明确显示的角色等级；看不到就是 null，不要猜"),
    stamina: z.string().nullable(),
    other: z.array(z.object({ name: z.string(), value: z.string() })).describe("其他能看到的数值"),
  }),
  progress: z.string().describe("相对目标进展到哪里了"),
  action: z.object({
    type: z
      .enum(["click", "repeat", "press", "drag", "wait", "key", "skip"])
      .describe("skip：只在 [目标] 里写了「这一步可以跳过」时用，表示确认游戏里没有这一步要的功能，reason 写找过哪些地方"),
    x: z.number().nullable(),
    y: z.number().nullable(),
    toX: z.number().nullable().describe("drag 的终点"),
    toY: z.number().nullable(),
    ms: z.number().nullable().describe("wait 或 press（长按）的时长"),
    key: z.string().nullable(),
    target: z.string().describe("点的是什么"),
    reason: z.string(),
    expect: z.string().describe("执行后预期看到什么"),
  }),
  memoryWrites: z.array(
    z.object({
      scope: z.enum(["screen", "fact", "subgoal"]),
      key: z.string().nullable(),
      text: z.string(),
    }),
  ),
});

export type Step = z.infer<typeof StepSchema>;

// 去掉 $schema：claude --json-schema 不认 draft 2020-12 的元数据引用
const { $schema: _, ...stepJsonSchema } = z.toJSONSchema(StepSchema);
export const StepJsonSchema = stepJsonSchema;
