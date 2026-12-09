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
}

export interface Signals {
  /** 目前从上报里看到的最高等级；还没收到过等级时为 null */
  level: number | null;
  reports: Report[];
}

function parse(req: Request): Report | null {
  if (req.method() !== "POST" || !/\/reports(\?|$)/.test(new URL(req.url()).pathname + "?")) return null;
  let body: any;
  try {
    body = req.postDataJSON();
  } catch {
    return null;
  }
  if (!body || typeof body.type !== "string") return null;
  const role = body.payload?.role ?? {};
  const level = Number(role.level);
  // 只保留需要的字段，不存 cookie、设备指纹等
  return {
    t: new Date().toISOString(),
    type: body.type,
    level: Number.isFinite(level) && role.level !== undefined ? level : null,
    exp: role.exp ?? null,
    gold: role.virtual_balance?.gold ?? null,
    diamond: role.virtual_balance?.diamond ?? null,
  };
}

/** 开始监听上报。onReport 在每条上报到达时调用（可选）。 */
export function watchSignals(context: BrowserContext, onReport?: (r: Report, s: Signals) => void): Signals {
  const signals: Signals = { level: null, reports: [] };
  context.on("request", (req) => {
    const r = parse(req);
    if (!r) return;
    signals.reports.push(r);
    if (r.level !== null && (signals.level === null || r.level > signals.level)) signals.level = r.level;
    onReport?.(r, signals);
  });
  return signals;
}
