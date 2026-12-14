/**
 * 打点录制：打点校验的局（目标写了 tracking）里，把出报告要用的东西记下来（报告见 report.ts）。
 *
 * 只旁听浏览器发出的平台上报（/reports），和 signals.ts 一样不碰页面、不连任何别的服务：
 *   每条上报的内容，发出那一刻的截图，它属于第几步、第几个账号、第几次刷新之后。
 * 规则不在这里：报告按 yaml 里每一步的成功条件（success）判，录制时把当时的步骤配置一起存下。
 *
 * 上报里的 page（设备指纹、UA）、app_url / plt_url（可能带凭据）不存。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import type { Success } from "../config.js";
import { reportBody } from "../signals.js";

/** 局目录里的录制文件；截图在 SHOT_DIR 下 */
export const TRACKING_FILE = "tracking.json";
const SHOT_DIR = "tracking";

export interface RecordedEvent {
  /** 上报里留下的字段 */
  body: { version?: string; type: string; uuid?: string; time?: string; ctwid?: string; appid?: string; payload: unknown };
  /** 上报自己带的时间（毫秒），没有就是收到的时间 */
  timestamp: number;
  /** 发出那一刻的截图（相对局目录）；没截到为 null */
  screenshot: string | null;
  /** 第几步（从 0 起）、第几个账号（从 1 起）、第几个会话（每刷新一次加 1，换号从 1 重新数） */
  step: number;
  account: number;
  session: number;
}

export interface RecordedStep {
  id: string;
  name: string;
  success: Success;
  /** 这一步属于哪个阶段：1 一般校验，2 异常检测校验（目标的 tracking；start: new-account 那一步起是 2） */
  stage: 1 | 2;
  /** 这一步在第几个账号上做的；还没做到为 null */
  account: number | null;
  startedAt: number | null;
  /** 可选的步没做成、跳过了：原因 */
  skipped?: string;
}

export interface TrackingRecord {
  appId: string;
  goalId: string;
  url: string;
  startedAt: number;
  endedAt: number;
  steps: RecordedStep[];
  /** 每次刷新（会话开始）的时间和所在账号 */
  refreshes: { timestamp: number; account: number }[];
  events: RecordedEvent[];
}

export class TrackingRecorder {
  private readonly record: TrackingRecord;
  private page: Page | null = null;
  private step = 0;
  private account = 1;
  private session = 1;
  /** 当前会话里有没有上报：打开游戏时的跳转不算刷新 */
  private sessionHasEvents = false;
  private shots: Promise<void>[] = [];
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly outDir: string,
    opts: { appId: string; goalId: string; url: string; stage: 1 | 2; steps: { id: string; name: string; success: Success; start: string }[] },
  ) {
    const now = Date.now();
    let stage = opts.stage;
    this.record = {
      appId: opts.appId,
      goalId: opts.goalId,
      url: opts.url,
      startedAt: now,
      endedAt: now,
      steps: opts.steps.map((s) => {
        if (s.start === "new-account") stage = 2;
        return { id: s.id, name: s.name, success: s.success, stage, account: null, startedAt: null };
      }),
      refreshes: [],
      events: [],
    };
    this.enterStep(0);
  }

  /** 每开一个浏览器调一次，要在打开游戏地址之前（openGame 的 before） */
  attach(context: BrowserContext, page: Page): void {
    this.page = page;
    context.on("request", (req) => {
      if (page !== this.page) return;
      // 主页面整页导航：刷新（恢复卡死时的刷新也算）
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        if (!this.sessionHasEvents) return;
        this.session += 1;
        this.sessionHasEvents = false;
        this.record.refreshes.push({ timestamp: Date.now(), account: this.account });
        return;
      }
      const body = reportBody(req);
      if (body) this.onBeacon(page, body);
    });
  }

  /** 进入第 i 步（换新号的步先调 newAccount） */
  enterStep(i: number): void {
    this.step = i;
    const s = this.record.steps[i];
    s.account = this.account;
    s.startedAt = Date.now();
    this.write();
  }

  /** 当前这一步跳过了（可选的步，功能找不到） */
  skipStep(reason: string): void {
    this.record.steps[this.step].skipped = reason;
    this.write();
  }

  /** 换新号：之后的上报算下一个账号的。调用后用新浏览器再 attach */
  newAccount(): void {
    this.page = null;
    this.account += 1;
    this.session = 1;
    this.sessionHasEvents = false;
  }

  private onBeacon(page: Page, body: any): void {
    const { version, type, uuid, time, ctwid, appid, payload } = body;
    const event: RecordedEvent = {
      body: { version, type, uuid, time, ctwid, appid, payload: payload ?? {} },
      timestamp: Number(time) || Date.now(),
      screenshot: null,
      step: this.step,
      account: this.account,
      session: this.session,
    };
    this.sessionHasEvents = true;
    this.record.events.push(event);
    this.write();
    const file = `${SHOT_DIR}/${String(this.record.events.length).padStart(4, "0")}-${String(type).replace(/\W/g, "_")}.jpg`;
    this.shots.push(
      (async () => {
        try {
          const jpeg = await page.screenshot({ type: "jpeg", quality: 60, timeout: 10_000 });
          await mkdir(join(this.outDir, SHOT_DIR), { recursive: true });
          await writeFile(join(this.outDir, file), jpeg);
          event.screenshot = file;
        } catch {
          // 页面正在刷新、已经关掉：这条上报没有截图
        }
      })(),
    );
  }

  /** 每来一条就落盘（排队写），中途崩了也留得下已经录到的 */
  private write(): Promise<unknown> {
    this.writing = this.writing
      .then(() => {
        this.record.endedAt = Date.now();
        return writeFile(join(this.outDir, TRACKING_FILE), JSON.stringify(this.record, null, 2));
      })
      .catch(() => {});
    return this.writing;
  }

  /** 局结束：等截图写完，写 tracking.json */
  async finish(): Promise<void> {
    await Promise.race([Promise.all(this.shots), new Promise((resolve) => setTimeout(resolve, 15_000))]);
    await this.write();
  }
}
