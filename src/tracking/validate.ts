/**
 * 打点事件的细则校验：字段结构（JSON schema）、时间间隔 / 顺序、重复、字段一致、不该出现的事件、v2 版本。
 * 和 H5 Helper 导出报告用的是同一套判定，提示文字也一样。
 *
 * 判定逻辑从 launch-hub 的 TestHub/Web/server/tracking/validate.ts 搬来（它移植自 H5 Helper Desktop 的 useTrackingEvents.ts）；
 * 要改判定先改那边，再同步过来。规则数据是 games/tracking-rules.json（从 hh 导出的一份，运行时不连 hh）。
 *
 * 和原版唯一的不同：校验是局结束后做的，"现在"由调用方传入（录制结束的时间），不用 Date.now()。
 */
import { Ajv, type ValidateFunction } from "ajv";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const localizeZh = require("ajv-i18n/localize/zh") as (errors: unknown) => void;

export type AppendedRule = "validation_logic" | "validation_schemas" | "validation_properties" | "validation_duplicated" | "validation_anomaly";

export interface Constraint {
  from: string;
  to: string;
  min_interval?: string;
  max_interval?: string;
  type: "forward" | "reverse" | "all";
  forward_error?: string;
  reverse_error?: string;
  strict?: boolean;
}

export interface ChecklistItem {
  action: "exist" | "changed";
  name: string;
  condition: string[];
  appended_rules: AppendedRule[];
}

interface LoginLogic {
  unexpected_targets: string[];
  timing_constraints?: Constraint[];
}

export interface TrackingEventRule {
  checklist?: ChecklistItem[];
  anomaly_checklist?: ChecklistItem[];
  game_targets?: string[];
  platform_targets?: string[];
  validation_duplicated?: { no_duplicated_targets?: { global?: string[]; session?: string[] } };
  validation_logic?: { common?: { timing_constraints?: Constraint[] }; first_login?: LoginLogic; non_first_login?: LoginLogic };
  validation_anomaly?: { first_login?: LoginLogic; non_first_login?: LoginLogic };
  validation_properties?: { consistency_columns: Record<string, string[]>; targets: string[] };
  validation_schemas?: Record<string, { syntax: unknown; targets: string[] }>;
}

export interface TrackingEventBody {
  appid?: string;
  ctwid?: string;
  page?: unknown;
  time?: string;
  uuid?: string;
  version?: string;
  type: string;
  payload: any;
}

export interface TrackingEvent {
  id: string;
  event: TrackingEventBody;
  timestamp: number;
  // Screenshot file (in the session's folder) taken when the beacon was sent.
  screenshot?: string | null;
  source?: "page" | "sse";
  stepRules?: AppendedRule[];
}

export interface Rule {
  key: string;
  message: string;
}

export interface ValidatedTrackingEvent extends TrackingEvent {
  status: "success" | "failed";
  isMissingEvent: boolean;
  errorRules: Rule[];
  successRules: Rule[];
}

// ── Messages (desktop's zh-CN strings) ──────────────────────────────────────
const MESSAGES: Record<string, string> = {
  tooClose: "{action} 事件与 {targets} 事件太近",
  tooFar: "{action} 事件与 {targets} 事件太远",
  eventMissingAfter: "缺失必要事件 {action}，應在 {before} 後觸發",
  eventMissingBefore: "缺失必要事件 {action}，應在 {after} 前觸發",
  eventShouldBefore: "{action} 事件应该在 {targets} 之前",
  eventNoDuplication: "{action} 事件不能重复",
  eventNoDuplicationGlobal: "{action} 事件用户生涯仅能有一次",
  eventNoDuplicationSuccess: "{action} 事件不重复",
  eventNoDuplicationGlobalSuccess: "{action} 事件用户生涯仅一次",
  eventUnexpected: "{action} 事件不该出现",
  propertyInconsistent: "{key} 的值与其他事件不一致",
  propertyInconsistentSuccess: "{key} 的值与其他事件一致",
  schemaValidationSuccess: "schema 校验通过",
  versionShouldBeV2: "version 应为 v2",
  timingConstraintSuccess: "{action} 事件与 {targets} 事件的时间间隔符合要求",
  orderConstraintFromSuccess: "{action} 事件后跟随 {targets} 事件，顺序正确",
  orderConstraintFromStrictFailed: "{targets} 与 {action} 中间不得有其他事件",
  orderConstraintToSuccess: "{action} 事件在 {targets} 事件之后，顺序正确",
};

export type Translate = (key: string, params?: Record<string, string>) => string;

// Desktop's keys are "gaming.tracking.validation.<name>"; a rule's own
// forward_error is a literal message (vue-i18n returns unknown keys as-is).
export const zhTranslate: Translate = (key, params = {}) => {
  const template = MESSAGES[key.replace(/^gaming\.tracking\.validation\./, "")] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, name: string) => params[name] ?? `{${name}}`);
};

// The translator of the validation in progress (validation is synchronous).
let translate: Translate = zhTranslate;
const t = (name: string, params?: Record<string, string>) =>
  translate(MESSAGES[name] ? `gaming.tracking.validation.${name}` : name, params);

// ── Checks ──────────────────────────────────────────────────────────────────
const ajv = new Ajv({ allowUnionTypes: true, allowMatchingProperties: true, allErrors: true, strict: false });
const schemaValidatorCache = new Map<string, ValidateFunction>();

export function getByPath(obj: any, path: string): any {
  return path.split(".").reduce((acc, key) => acc?.[key], obj);
}

function getSchemaValidateResult(event: TrackingEvent, schema: TrackingEventRule["validation_schemas"]) {
  const validationKey = "schemaValidation";
  const matching = Object.entries(schema || {}).filter(([, item]) => item.targets.includes(event.event.type));
  if (matching.length === 0) return { errorRules: [] as Rule[], successRules: [] as Rule[] };

  const validators = matching.map(([schemaKey, item]) => {
    // Rules can change between sessions; key the cache by content too.
    const cacheKey = `${schemaKey}:${JSON.stringify(item.syntax)}`;
    let validator = schemaValidatorCache.get(cacheKey);
    if (!validator) {
      validator = ajv.compile(item.syntax as object);
      schemaValidatorCache.set(cacheKey, validator);
    }
    return validator;
  });

  const allErrors = validators
    .map((validate) => (validate(event.event.payload) ? false : validate.errors))
    .filter((item) => item !== false)
    .map((errors) =>
      (errors ?? []).map((err) => {
        localizeZh([err]);
        return ajv.errorsText([err], { dataVar: "payload" });
      }),
    );

  if (allErrors.length && allErrors.length === validators.length) {
    // 一种事件对着几份 schema（满足一份就行）时，报错最少的那份最接近，报它的错（原版报第一份的，会多出不相干的字段）
    allErrors.sort((x, y) => x.length - y.length);
    return { errorRules: allErrors[0].map((message) => ({ key: validationKey, message })), successRules: [] as Rule[] };
  }
  return { errorRules: [] as Rule[], successRules: [{ key: validationKey, message: t("schemaValidationSuccess") }] };
}

function parseInterval(interval: string): number {
  if (!interval) return 0;
  let total = 0;
  const minutes = interval.match(/(\d+)m(?!s)/);
  if (minutes) total += parseInt(minutes[1]) * 60_000;
  const seconds = interval.match(/(\d+)s/);
  if (seconds) total += parseInt(seconds[1]) * 1000;
  const ms = interval.match(/(\d+)ms/);
  if (ms) total += parseInt(ms[1]);
  return total;
}

function buildMissingEvent(input: { type: string; timestamp: number; beforeEventName?: string; afterEventName?: string }): ValidatedTrackingEvent {
  const message = input.beforeEventName
    ? t("eventMissingAfter", { before: input.beforeEventName, action: input.type })
    : t("eventMissingBefore", { after: input.afterEventName!, action: input.type });
  return {
    id: crypto.randomUUID(),
    event: { type: input.type, payload: {} },
    timestamp: input.timestamp,
    status: "failed",
    errorRules: [{ key: "eventMissing" + input.type, message }],
    successRules: [],
    screenshot: null,
    isMissingEvent: true,
  };
}

function getConstraintValidateResult(event: TrackingEvent, events: TrackingEvent[], constraints: Constraint[], targetTypes: string[], now: number) {
  const currentAction = event.event.type;
  const currentEventIndex = events.findIndex((item) => item.id === event.id);
  const errorRules: Rule[] = [];
  const successRules: Rule[] = [];
  const appendEvents: ValidatedTrackingEvent[] = [];

  for (const constraint of constraints) {
    if (constraint.from !== currentAction && constraint.to !== currentAction) continue;
    const minInterval = parseInterval(constraint.min_interval || "");
    const maxInterval = constraint.max_interval ? parseInterval(constraint.max_interval) : Infinity;
    const shouldCheckForward = ["forward", "all"].includes(constraint.type);
    const shouldCheckReverse = ["reverse", "all"].includes(constraint.type);

    // 1. The current event is the 'from' event.
    if (constraint.from === currentAction) {
      if (shouldCheckForward) {
        const hasTo = events.some((e) => e.event.type === constraint.to);
        if (!hasTo && now >= event.timestamp + maxInterval) {
          appendEvents.push(buildMissingEvent({ type: constraint.to, beforeEventName: constraint.from, timestamp: event.timestamp + 1 }));
        }
      }
      // A 'to' before this 'from' is an order error unless an earlier 'from' matched it.
      const earlierTo = events.slice(0, currentEventIndex).filter((item) => item.event.type === constraint.to);
      const hasUnmatchedPreviousTo = earlierTo.some((toEvent) => {
        const toIndex = events.findIndex((e) => e.id === toEvent.id);
        return !events.slice(0, toIndex).findLast((e) => e.event.type === constraint.from);
      });
      if (hasUnmatchedPreviousTo) {
        errorRules.push({
          key: "orderConstraint" + constraint.from + constraint.to,
          message: t("eventShouldBefore", { action: constraint.from, targets: constraint.to }),
        });
      } else {
        const paired = events.slice(currentEventIndex + 1).some((toEvent) => {
          if (toEvent.event.type !== constraint.to) return false;
          const toIndex = events.findIndex((e) => e.id === toEvent.id);
          return events.slice(0, toIndex).findLast((e) => e.event.type === constraint.from)?.id === event.id;
        });
        if (paired) {
          successRules.push({
            key: "orderConstraint" + constraint.from + constraint.to,
            message: t("orderConstraintFromSuccess", { action: constraint.from, targets: constraint.to }),
          });
        }
      }
    }

    // 2. The current event is the 'to' event.
    if (constraint.to === currentAction) {
      const nearestFrom = events.slice(0, currentEventIndex).findLast((item) => item.event.type === constraint.from);
      if (!nearestFrom) {
        const hasFrom = events.some((e) => e.event.type === constraint.from);
        if (!hasFrom && (shouldCheckReverse || shouldCheckForward)) {
          appendEvents.push(buildMissingEvent({ type: constraint.from, afterEventName: constraint.to, timestamp: event.timestamp - 1 }));
        }
        continue;
      }
      if (constraint.type === "reverse") {
        const anotherTo = events
          .slice(0, currentEventIndex)
          .some((item) => item.timestamp > nearestFrom.timestamp && item.event.type === constraint.to);
        if (anotherTo) continue;
      }
      if (constraint.type === "all") {
        const anotherFrom = events
          .slice(0, currentEventIndex)
          .some((item) => item.timestamp > nearestFrom.timestamp && item.event.type === constraint.from);
        if (anotherFrom) continue;
      }
      const interval = event.timestamp - nearestFrom.timestamp;
      if (interval < minInterval) {
        errorRules.push({
          key: "timingConstraint" + constraint.from + constraint.to,
          message: t(constraint.forward_error || "tooClose", { action: constraint.to, targets: constraint.from }),
        });
      } else if (interval > maxInterval) {
        errorRules.push({
          key: "timingConstraint" + constraint.from + constraint.to,
          message: t(constraint.forward_error || "tooFar", { action: constraint.to, targets: constraint.from }),
        });
      } else {
        if (constraint.strict) {
          let strictPaired = true;
          for (let i = currentEventIndex - 1; i >= 0; i--) {
            const previous = events[i];
            if (previous.event.type === constraint.from) break;
            if (targetTypes.includes(previous.event.type)) {
              strictPaired = false;
              break;
            }
          }
          if (!strictPaired) {
            errorRules.push({
              key: "orderConstraintStrict" + constraint.from + constraint.to,
              message: t("orderConstraintFromStrictFailed", { action: constraint.from, targets: constraint.to }),
            });
            continue;
          }
        }
        successRules.push({
          key: "timingConstraint" + constraint.from + constraint.to,
          message: t("timingConstraintSuccess", { action: constraint.to, targets: constraint.from }),
        });
        successRules.push({
          key: "orderConstraint" + constraint.from + constraint.to,
          message: t("orderConstraintToSuccess", { action: constraint.to, targets: constraint.from }),
        });
      }
    }
  }
  return { errorRules, successRules, appendEvents };
}

function getDuplicationValidateResult(
  globalAllEvents: TrackingEvent[],
  event: TrackingEvent,
  events: TrackingEvent[],
  duplicated: TrackingEventRule["validation_duplicated"],
) {
  const successRules: Rule[] = [];
  const errorRules: Rule[] = [];
  const action = event.event.type;

  if ((duplicated?.no_duplicated_targets?.session || []).includes(action)) {
    const same = events.filter((e) => e.event.type === action);
    // Only the last one is marked as the duplicate.
    if (same.length > 1 && same.at(-1)?.id === event.id) {
      errorRules.push({ key: "eventNoDuplication" + action, message: t("eventNoDuplication", { action }) });
    } else {
      successRules.push({ key: "eventNoDuplication" + action, message: t("eventNoDuplicationSuccess", { action }) });
    }
  }
  if ((duplicated?.no_duplicated_targets?.global || []).includes(action)) {
    const same = globalAllEvents.filter((e) => e.event.type === action);
    if (same.length > 1 && same[0].id !== event.id) {
      errorRules.push({ key: "eventNoDuplicationGlobal" + action, message: t("eventNoDuplicationGlobal", { action }) });
    } else {
      successRules.push({ key: "eventNoDuplicationGlobal" + action, message: t("eventNoDuplicationGlobalSuccess", { action }) });
    }
  }
  return { errorRules, successRules };
}

function getLogicValidateResult(
  event: TrackingEvent,
  events: TrackingEvent[],
  logic: TrackingEventRule["validation_logic"],
  targetTypes: string[],
  now: number,
) {
  const successRules: Rule[] = [];
  const errorRules: Rule[] = [];
  const action = event.event.type;
  const lastPlayerEvent = events.findLast((e) => e.event.type === "p_register" || e.event.type === "p_login");
  const isFirstLogin = lastPlayerEvent?.event.type === "p_register" || lastPlayerEvent?.event.payload?.custom?.is_app_new_user;
  const unexpected = isFirstLogin ? logic?.first_login?.unexpected_targets || [] : logic?.non_first_login?.unexpected_targets || [];
  if (unexpected.includes(action)) errorRules.push({ key: "eventUnexpected" + action, message: t("eventUnexpected", { action }) });

  const constraints = [
    ...(logic?.common?.timing_constraints || []),
    ...((isFirstLogin ? logic?.first_login?.timing_constraints : logic?.non_first_login?.timing_constraints) || []),
  ];
  const result = getConstraintValidateResult(event, events, constraints, targetTypes, now);
  errorRules.push(...result.errorRules);
  successRules.push(...result.successRules);
  return { errorRules, successRules, appendEvents: result.appendEvents };
}

function getPropertyValidateResult(event: TrackingEvent, events: TrackingEvent[], properties: TrackingEventRule["validation_properties"]) {
  const targets = properties?.targets || [];
  if (!properties || !targets.includes(event.event.type)) return { errorRules: [] as Rule[], successRules: [] as Rule[] };
  const errorRules: Rule[] = [];
  const successRules: Rule[] = [];
  for (const key in properties.consistency_columns) {
    const paths = properties.consistency_columns[key];
    const values: unknown[] = [];
    let firstEvent: TrackingEvent | undefined;
    for (const sessionEvent of events) {
      if (!targets.includes(sessionEvent.event.type)) continue;
      for (const path of paths) {
        const value = getByPath(sessionEvent.event.payload, path);
        if (value !== undefined) {
          if (!values.includes(value)) values.push(value);
          firstEvent ??= sessionEvent;
        }
      }
    }
    if (values.length > 1 && firstEvent !== event) {
      errorRules.push({ key: "propertyInconsistent" + key, message: t("propertyInconsistent", { key }) });
    } else {
      successRules.push({ key: "propertyInconsistent" + key, message: t("propertyInconsistentSuccess", { key }) });
    }
  }
  return { errorRules, successRules };
}

// How far through the checklist these events get (skipped steps count as done).
export function getStepIndex(events: TrackingEvent[], checklist: ChecklistItem[] = [], skippedSteps: Set<number> = new Set()): number {
  let index = 0;
  for (let i = 0; i < checklist.length; i++) {
    const item = checklist[i];
    if (skippedSteps.has(i)) {
      index++;
      continue;
    }
    let finished = false;
    if (item.action === "exist") {
      finished = item.condition.every((condition) => events.some((e) => e.event.type === condition));
    } else if (item.action === "changed") {
      const values = events.map((e) => getByPath(e.event, item.condition.toString())).filter(Boolean);
      finished = new Set(values).size >= 2;
    }
    if (!finished) return index;
    index++;
  }
  return index;
}

function removeDuplicatedAppendEvents(events: ValidatedTrackingEvent[]): ValidatedTrackingEvent[] {
  const result: ValidatedTrackingEvent[] = [];
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (!event.isMissingEvent) {
      result.push(event);
      continue;
    }
    // Skip a missing event of the same type as the previous missing one.
    let j = i - 1;
    while (events[j] && !events[j].isMissingEvent) j--;
    if (events[j]?.event.type === event.event.type) continue;
    result.push(event);
  }
  return result;
}

export function getValidatedEvents(
  allSessions: Array<{ events: TrackingEvent[] }>,
  events: TrackingEvent[],
  rule: TrackingEventRule,
  now: number = Date.now(),
  translator: Translate = zhTranslate,
): ValidatedTrackingEvent[] {
  translate = translator;
  if (!rule || !rule.game_targets) {
    return events.map((event) => ({ ...event, isMissingEvent: false, status: "success", errorRules: [], successRules: [] }));
  }
  const globalAllEvents = allSessions.flatMap((s) => s.events);
  const targetTypes = (rule.game_targets || []).concat(rule.platform_targets || []);
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const appendEvents: ValidatedTrackingEvent[] = [];

  const result = sorted.map((e): ValidatedTrackingEvent => {
    const schema = getSchemaValidateResult(e, rule.validation_schemas);
    const property = getPropertyValidateResult(e, sorted, rule.validation_properties);
    const duplication = getDuplicationValidateResult(globalAllEvents, e, sorted, rule.validation_duplicated);
    const logic = getLogicValidateResult(e, sorted, rule.validation_logic, targetTypes, now);

    // Only the checks the current checklist step asks for can fail.
    if (e.stepRules && !e.stepRules.includes("validation_schemas")) schema.errorRules = [];
    if (e.stepRules && !e.stepRules.includes("validation_properties")) property.errorRules = [];
    if (e.stepRules && !e.stepRules.includes("validation_duplicated")) duplication.errorRules = [];
    if (e.stepRules && !e.stepRules.includes("validation_logic")) {
      logic.errorRules = [];
      logic.appendEvents = [];
    }
    if (e.event.version !== "v2" && !e.event.type.startsWith("p_")) {
      schema.errorRules.push({ key: "version", message: t("versionShouldBeV2") });
    }
    appendEvents.push(...logic.appendEvents);
    const errorRules = [...schema.errorRules, ...property.errorRules, ...duplication.errorRules, ...logic.errorRules];
    return {
      ...e,
      isMissingEvent: false,
      status: errorRules.length > 0 ? "failed" : "success",
      errorRules,
      successRules: [...schema.successRules, ...property.successRules, ...duplication.successRules, ...logic.successRules],
    };
  });

  return removeDuplicatedAppendEvents(result.concat(appendEvents).sort((a, b) => a.timestamp - b.timestamp));
}

export interface StageState {
  stage: 1 | 2;
  secondCompletedTime: number | null;
  skippedSteps: Set<number>;
}

export interface ValidatedSession {
  index: number;
  timestamp: number;
  events: ValidatedTrackingEvent[]; // only the rule's target types (desktop's compositedEvents)
}

// Desktop's useTrackingEvent: tag every event with the rules of the checklist
// step it belongs to, then validate each refresh ("Session N") separately.
export function validateSessions(
  sessions: Array<{ index: number; timestamp: number; events: TrackingEvent[] }>,
  rule: TrackingEventRule | null,
  state: StageState,
  now: number = Date.now(),
): ValidatedSession[] {
  const r = rule ?? ({} as TrackingEventRule);
  const allowed = (r.game_targets || []).concat(r.platform_targets || []);
  const checklist = state.stage === 1 ? r.checklist : r.anomaly_checklist;
  const all = sessions.flatMap((s) => s.events);
  const tagged = sessions.map((s) => ({
    ...s,
    events: s.events.map((event) => {
      const index = all.indexOf(event);
      let stepRules = (checklist?.[getStepIndex(all.slice(0, index + 1), checklist, state.skippedSteps)] || ({} as ChecklistItem)).appended_rules || [];
      // Past the last step of stage 2, keep applying the last step's rules.
      if (state.stage === 2 && stepRules.length === 0) stepRules = checklist?.at(-1)?.appended_rules || [];
      return { ...event, stepRules: stepRules.map((x) => (x === "validation_anomaly" ? "validation_logic" : x)) as AppendedRule[] };
    }),
  }));
  return tagged.map((s) => {
    let logic = r.validation_logic;
    // Stage 2 checks the anomaly logic until its checklist is complete.
    if (state.stage === 2 && (!state.secondCompletedTime || s.timestamp < state.secondCompletedTime)) {
      logic = r.validation_anomaly as TrackingEventRule["validation_logic"];
    }
    const events = getValidatedEvents(tagged, s.events, { ...r, validation_logic: logic }, now);
    return { index: s.index, timestamp: s.timestamp, events: events.filter((e) => allowed.includes(e.event.type)) };
  });
}
