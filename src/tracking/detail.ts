/**
 * 上报细则校验：拿规则文件（games/tracking-rules.json）逐条检查录到的上报——
 * 字段（JSON schema，少字段、类型不对）、时间和顺序、重复、不该出现、缺失、几条上报之间字段一致。
 *
 * 规则文件是从 hh 导出一次存下来的，所有游戏共用；这里只读文件，不连任何外部服务。判定逻辑在 validate.ts。
 * 没有规则文件就不做这项校验（报告里没有这一块）。
 */
import { readFile } from "node:fs/promises";
import { trackingRulesPath } from "../paths.js";
import type { RecordedEvent, TrackingRecord } from "./recorder.js";
import { getValidatedEvents, type AppendedRule, type Constraint, type TrackingEvent, type TrackingEventRule } from "./validate.js";

/** 服务端发的事件：浏览器里看不到，录不到，所以不校验它，牵涉它的时间约束也不算 */
const SERVER_ONLY = ["p_paysucceed"];

/** 一条上报的校验结果 */
export interface EventCheck {
  errors: string[];
  passed: string[];
}

/** 规则要求有、实际没有的上报 */
export interface MissingEvent {
  type: string;
  message: string;
  stage: 1 | 2;
  timestamp: number;
}

export interface DetailResult {
  /** 规则里要校验的事件名（游戏事件在前，平台事件在后） */
  targets: string[];
  serverOnly: string[];
  checks: Map<RecordedEvent, EventCheck>;
  missing: MissingEvent[];
}

export async function loadTrackingRules(): Promise<TrackingEventRule | null> {
  try {
    return JSON.parse(await readFile(trackingRulesPath, "utf8"));
  } catch {
    return null;
  }
}

const visible = (list: Constraint[] | undefined) => (list ?? []).filter((c) => !SERVER_ONLY.includes(c.from) && !SERVER_ONLY.includes(c.to));

/** 这个阶段用的时间/顺序规则：阶段 2 用异常检测那一套；去掉牵涉服务端事件的约束 */
function logicOf(rule: TrackingEventRule, stage: 1 | 2): TrackingEventRule["validation_logic"] {
  const src = (stage === 2 ? rule.validation_anomaly : rule.validation_logic) as TrackingEventRule["validation_logic"];
  if (!src) return src;
  return {
    common: { timing_constraints: visible(src.common?.timing_constraints) },
    first_login: src.first_login && { ...src.first_login, timing_constraints: visible(src.first_login.timing_constraints) },
    non_first_login: src.non_first_login && { ...src.non_first_login, timing_constraints: visible(src.non_first_login.timing_constraints) },
  };
}

/**
 * 一条上报要过哪几类检查（和规则文件里 checklist 每一项的 appended_rules 对应）：
 * 阶段 2 → 字段 + 时间/顺序；切换服的步（成功条件是 changed）→ 字段 + 重复（换服后再发 g_login 之类是正常的）；其余全查。
 */
function rulesOf(record: TrackingRecord, e: RecordedEvent): AppendedRule[] {
  const st = record.steps[e.step];
  if (st?.stage === 2) return ["validation_schemas", "validation_logic"];
  if (st?.success.changed !== undefined) return ["validation_schemas", "validation_duplicated"];
  return ["validation_schemas", "validation_logic", "validation_properties", "validation_duplicated"];
}

/** 校验一局录到的上报。按账号、会话（每刷新一次是一个新会话）分开校验，和 H5 Helper 一样 */
export function validateRecord(record: TrackingRecord, rule: TrackingEventRule): DetailResult {
  const targets = [...(rule.game_targets ?? []), ...(rule.platform_targets ?? [])];
  const checks = new Map<RecordedEvent, EventCheck>();
  const missing: MissingEvent[] = [];
  const origin = new Map<string, RecordedEvent>();
  const now = record.endedAt ?? Date.now();

  // 账号 → 会话 → 上报
  const accounts = new Map<number, Map<number, TrackingEvent[]>>();
  record.events.forEach((e, i) => {
    const id = String(i);
    origin.set(id, e);
    const sessions = accounts.get(e.account) ?? new Map<number, TrackingEvent[]>();
    accounts.set(e.account, sessions);
    const list = sessions.get(e.session) ?? [];
    sessions.set(e.session, list);
    list.push({ id, event: e.body as TrackingEvent["event"], timestamp: e.timestamp, screenshot: e.screenshot, stepRules: rulesOf(record, e) });
  });

  for (const sessions of accounts.values()) {
    const all = [...sessions.values()].map((events) => ({ events }));
    for (const events of sessions.values()) {
      const stage = record.steps[origin.get(events[0]!.id)!.step]?.stage ?? 1;
      for (const v of getValidatedEvents(all, events, { ...rule, validation_logic: logicOf(rule, stage) }, now)) {
        if (!targets.includes(v.event.type) || SERVER_ONLY.includes(v.event.type)) continue;
        if (v.isMissingEvent) {
          missing.push({ type: v.event.type, message: v.errorRules.map((r) => r.message).join("；"), stage, timestamp: v.timestamp });
          continue;
        }
        checks.set(origin.get(v.id)!, { errors: v.errorRules.map((r) => r.message), passed: v.successRules.map((r) => r.message) });
      }
    }
  }
  return { targets, serverOnly: SERVER_ONLY.filter((t) => targets.includes(t)), checks, missing };
}
