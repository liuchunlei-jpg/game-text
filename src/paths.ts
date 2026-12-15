/**
 * 存储路径，按生命周期分三处：
 *
 * games/                     配置，提交：npm run g -- new 生成初版（src/new-game.ts），人验收、修改
 *   _template.yaml           新游戏 yaml 的模板
 *   <appId>.yaml             测什么：网址、目标、成功条件、上限
 *   <appId>.hints.md         怎么玩：给 AI 的提示，带来源
 *
 * autoscripts/<appId>/       自动脚本：模型写的，提交（见 docs/auto-onboarding.md）
 *   templates/               画面模板（所有目标共用，src/script/templates.ts）
 *   guides/                  引导标识：手指、✓ 等（所有目标共用，src/guide.ts）
 *   <goalId>/script.ts       游戏脚本：规则表（src/script/rules.ts）
 *   <goalId>/verify.json     最近一次 play --publish 的验证摘要：上线证据
 *
 * runs/<appId>/new/<时间>/   自动配置（new）的过程记录，不提交：打开游戏的截图、查到的资料
 * runs/<appId>/<goalId>/     原始局，不提交（大）
 *   demos/<时间>-run/        人类演示：程序永远不自动删
 *   train/<时间>/            训练（npm run g -- train）：round-N/、fixes/、summary.json、holes.md
 *   sessions/<时间>-run|-verify/   正式运行（以前的摸底局也在这里）、单独跑的验证
 *   play/<时间>/             一次 play：每一局、summary.json、report.html；只留记录，不改任何东西（上线后反复跑就是线上回归）
 *   regress/<时间>/          以前的线上回归（npm run g -- regress，已并入 play）
 */
import { join, resolve } from "node:path";

export const ROOT_DIR = resolve(import.meta.dirname, "..");
export const GAMES_DIR = join(ROOT_DIR, "games");
export const AUTOSCRIPTS_DIR = join(ROOT_DIR, "autoscripts");
export const RUNS_DIR = join(ROOT_DIR, "runs");

export const gameYamlPath = (appId: string) => join(GAMES_DIR, `${appId}.yaml`);
export const gameHintsPath = (appId: string) => join(GAMES_DIR, `${appId}.hints.md`);
/** 上报细则的规则（字段、时间顺序、重复……），所有游戏共用；从 hh 导出一次存下来的 */
export const trackingRulesPath = join(GAMES_DIR, "tracking-rules.json");
/** 所有游戏共用的提示（写法同 games/<appId>.hints.md，小节按 _template.yaml 校验） */
export const commonHintsPath = join(GAMES_DIR, "_common.hints.md");
/** 新游戏 yaml 的模板 */
export const gameTemplatePath = join(GAMES_DIR, "_template.yaml");
/** 一次自动配置（new）的过程记录 */
export const newGameDir = (appId: string, ts: string) => join(RUNS_DIR, appId, "new", ts);

/** 一款游戏的自动脚本：templates/、guides/ 所有目标共用 */
export const autoScriptDir = (appId: string) => join(AUTOSCRIPTS_DIR, appId);
/** 一个目标自己的：plan.md、plan.json、script.ts、verify.json */
export const goalScriptDir = (appId: string, goalId: string) => join(AUTOSCRIPTS_DIR, appId, goalId);

/** demos：人类演示；author：写脚本的会话记录；train：训练；play：跑局（npm run g -- play）；sessions：play --publish 和以前单独跑的局；regress：以前的线上回归 */
export type RunKind = "demos" | "author" | "train" | "play" | "sessions" | "regress";
export const runsDir = (appId: string, goalId: string, kind: RunKind) => join(RUNS_DIR, appId, goalId, kind);
