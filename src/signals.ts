import type { BrowserContext, Request } from "playwright";

/**
 * 平台上报（G123 统一的 /reports 接口）。只旁听浏览器发出的请求，不修改任何东西，
 * 所以不依赖游戏引擎；所有 G123 游戏都走这套上报。
 *
 * 升级时会发 type = "g_levelup"，payload.role.level 是升级后的等级。
 */
export interface Report {
  t: string;
  type: string;
  level: number | null;
  exp: string | null;
  gold: string | null;
  diamond: string | null;
  /** 成功条件要看的字段（watchSignals 的 capture），key 是从上报 body 算起的路径 */
  values?: Record<string, unknown>;
  /** 第几个账号（从 1 开始；分步目标里换新号后加 1） */
  account: number;
}

export interface Signals {
  /** 当前账号从上报里看到的最高等级；还没收到过等级时为 null */
  level: number | null;
  /** 所有账号的上报，按到达顺序 */
  reports: Report[];
  /** 当前是第几个账号 */
  account: number;
}

/** 换新号：之后的上报算新账号的，等级从头算 */
export function nextAccount(signals: Signals): void {
  signals.account += 1;
  signals.level = null;
}

function getByPath(obj: any, path: string): unknown {
  return path.split(".").reduce((acc, key) => acc?.[key], obj);
}

/** 请求是平台上报时返回它的 body（原样），不是就返回 null */
export function reportBody(req: Request): any | null {
  if (req.method() !== "POST" || !/\/reports(\?|$)/.test(new URL(req.url()).pathname + "?")) return null;
  let body: any;
  try {
    body = req.postDataJSON();
  } catch {
    return null;
  }
  return body && typeof body.type === "string" ? body : null;
}

function parse(req: Request, capture: string[], account: number): Report | null {
  const body = reportBody(req);
  return body ? toReport(body, capture, account) : null;
}

/** 上报 body → Report。t：收到的时间，不给就是现在 */
export function toReport(body: any, capture: string[], account: number, t = new Date().toISOString()): Report {
  const role = body.payload?.role ?? {};
  const level = Number(role.level);
  // 只保留需要的字段，不存 cookie、设备指纹等
  return {
    t,
    type: body.type,
    level: Number.isFinite(level) && role.level !== undefined ? level : null,
    exp: role.exp ?? null,
    gold: role.virtual_balance?.gold ?? null,
    diamond: role.virtual_balance?.diamond ?? null,
    ...(capture.length ? { values: Object.fromEntries(capture.map((p) => [p, getByPath(body, p) ?? null])) } : {}),
    account,
  };
}

/**
 * 开始监听上报。onReport 在每条上报到达时调用（可选）；capture 是还要取出的字段路径（比如 payload.game_server_id）。
 * into：接着记到已有的 Signals 里（换了浏览器之后用）。
 */
export function watchSignals(
  context: BrowserContext,
  onReport?: (r: Report, s: Signals) => void,
  capture: string[] = [],
  into?: Signals,
): Signals {
  const signals: Signals = into ?? { level: null, reports: [], account: 1 };
  context.on("request", (req) => {
    const r = parse(req, capture, signals.account);
    if (!r) return;
    signals.reports.push(r);
    if (r.level !== null && (signals.level === null || r.level > signals.level)) signals.level = r.level;
    onReport?.(r, signals);
  });
  return signals;
}
