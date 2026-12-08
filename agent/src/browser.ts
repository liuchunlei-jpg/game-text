import { chromium, type BrowserContext, type Page } from "playwright";
import type { Config } from "./config.js";
import { repeatClick, type RepeatOptions, type RepeatResult } from "./macro.js";

export interface Game {
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

/**
 * 打开游戏。
 * 默认每次新建一个干净的浏览器上下文，G123 会给它分配一个新账号；
 * 传 profileDir 则改用持久化 profile，继续同一个账号（调试用）。
 */
export async function openGame(config: Config, profileDir?: string): Promise<Game> {
  const b = config.browser;
  const launch = {
    channel: b.channel === "chromium" ? undefined : b.channel,
    headless: b.headless,
  };
  const ctxOptions = {
    viewport: b.viewport,
    // 截图像素 = CSS 像素 × scale；page.mouse 用 CSS 像素
    deviceScaleFactor: b.scale,
    locale: b.locale,
    httpCredentials: basicAuth(config.url),
  };

  let context: BrowserContext;
  let closeAll: () => Promise<void>;
  if (profileDir) {
    context = await chromium.launchPersistentContext(profileDir, { ...launch, ...ctxOptions });
    closeAll = () => context.close();
  } else {
    const browser = await chromium.launch(launch);
    context = await browser.newContext(ctxOptions);
    closeAll = () => browser.close();
  }

  const page = context.pages()[0] ?? (await context.newPage());
  await gotoGame(page, config.url);
  return { context, page, close: closeAll };
}

/**
 * 打开游戏地址，带容错：导航被中断（ERR_ABORTED，常见于页面加载时被脚本跳转）时，
 * 只要页面已经在游戏地址上就算成功；否则重试，最多 3 次。
 */
async function gotoGame(page: Page, url: string): Promise<void> {
  const target = new URL(url);
  const onGame = () => {
    try {
      const u = new URL(page.url());
      return u.origin === target.origin && u.pathname === target.pathname;
    } catch {
      return false;
    }
  };
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      return;
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes("ERR_INVALID_AUTH_CREDENTIALS") || attempt >= 3) throw err;
      await page.waitForTimeout(2000);
      if (onGame()) return;
      console.log(`    【重试】打开游戏失败（${msg.split("\n")[0]}），第 ${attempt + 1} 次尝试`);
    }
  }
}

/** stg 环境的 HTTP Basic 认证，从环境变量（或 agent/.env）读取；只发给指定的源。 */
function basicAuth(url: string) {
  const username = process.env.G123_BASIC_USER;
  const password = process.env.G123_BASIC_PASS;
  if (!username || !password) return undefined;
  return { username, password, origin: process.env.G123_BASIC_ORIGIN || new URL(url).origin };
}

export interface FrameBox {
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface Layout {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  /** 页面内容总尺寸；比视口大说明页面会滚动，截图看不到全部 */
  scroll: { width: number; height: number };
  /** 顶层页面里的 iframe，游戏通常在其中最大的那个里 */
  iframes: FrameBox[];
}

/** 记录页面布局：游戏 iframe 在视口里的位置和大小，用来决定视口尺寸和区分平台外壳。 */
export async function describeLayout(page: Page): Promise<Layout> {
  const info = await page.evaluate(() => ({
    scroll: {
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    },
    iframes: Array.from(document.querySelectorAll("iframe")).map((f) => {
      const r = f.getBoundingClientRect();
      const s = getComputedStyle(f);
      return {
        src: f.src,
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
        visible: r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none",
      };
    }),
  }));
  return {
    url: page.url(),
    title: await page.title(),
    viewport: page.viewportSize() ?? { width: 0, height: 0 },
    ...info,
  };
}

export type Action =
  | { type: "click"; x: number; y: number }
  | { type: "drag"; x: number; y: number; toX: number; toY: number }
  | { type: "press"; x: number; y: number; ms: number }
  | { type: "key"; key: string }
  | { type: "wait"; ms: number }
  /** 宏动作：在本地连续点击 (x, y)，直到画面大幅变化或达到上限，期间不调用 AI */
  | { type: "repeat"; x: number; y: number };

/**
 * 执行一个动作。坐标是视口 CSS 像素（scale=1 时等于截图像素）。
 * repeat 返回宏的执行情况，其他动作返回 null。
 */
export async function act(page: Page, a: Action, opts: RepeatOptions = {}): Promise<RepeatResult | null> {
  const vp = page.viewportSize() ?? { width: 0, height: 0 };
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < vp.width && y < vp.height;
  switch (a.type) {
    case "click":
      if (!inside(a.x, a.y)) throw new Error(`坐标 (${a.x}, ${a.y}) 超出视口 ${vp.width}×${vp.height}`);
      await page.mouse.click(a.x, a.y);
      return null;
    case "repeat":
      if (!inside(a.x, a.y)) throw new Error(`坐标 (${a.x}, ${a.y}) 超出视口 ${vp.width}×${vp.height}`);
      return repeatClick(page, a.x, a.y, opts);
    case "drag":
      if (!inside(a.x, a.y) || !inside(a.toX, a.toY)) throw new Error("拖动坐标超出视口");
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.mouse.move(a.toX, a.toY, { steps: 15 });
      await page.mouse.up();
      return null;
    case "press": // 长按
      if (!inside(a.x, a.y)) throw new Error(`坐标 (${a.x}, ${a.y}) 超出视口 ${vp.width}×${vp.height}`);
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.waitForTimeout(a.ms);
      await page.mouse.up();
      return null;
    case "key":
      await page.keyboard.press(a.key);
      return null;
    case "wait":
      await page.waitForTimeout(a.ms);
      return null;
  }
}

/** 把动作的坐标乘以 k（截图坐标 ↔ 视口坐标换算），结果取整。 */
export function scaleAction(a: Action, k: number): Action {
  const r = (v: number) => Math.round(v * k);
  switch (a.type) {
    case "click":
      return { ...a, x: r(a.x), y: r(a.y) };
    case "press":
      return { ...a, x: r(a.x), y: r(a.y) };
    case "repeat":
      return { ...a, x: r(a.x), y: r(a.y) };
    case "drag":
      return { ...a, x: r(a.x), y: r(a.y), toX: r(a.toX), toY: r(a.toY) };
    default:
      return a;
  }
}

/** 一行文字描述动作，用于日志和"最近几步"记忆。 */
export function describeAction(a: Action | null): string {
  if (!a) return "（无动作）";
  switch (a.type) {
    case "click":
      return `click(${a.x},${a.y})`;
    case "press":
      return `press(${a.x},${a.y},${a.ms}ms)`;
    case "repeat":
      return `repeat(${a.x},${a.y})`;
    case "drag":
      return `drag(${a.x},${a.y}→${a.toX},${a.toY})`;
    case "wait":
      return `wait ${a.ms}ms`;
    case "key":
      return `key ${a.key}`;
  }
}
