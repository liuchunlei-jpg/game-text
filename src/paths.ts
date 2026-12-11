/**
 * 存储路径，按生命周期分三处：
 *
 * games/                     配置，提交：npm run g -- new 生成初版（src/new-game.ts），人验收、修改
 *   _template.yaml           新游戏 yaml 的模板
 *   <appId>.yaml             测什么：网址、目标、成功条件、上限
 *   <appId>.hints.md         怎么玩：给 AI 的提示，带来源
 *
 * knowledge/<appId>/         程序生成的，提交（小，可以从局重新生成）
 *   manifest.json  screens.json  transitions.json  facts.json
 *   templates/               画面模板（游戏脚本用，src/script/templates.ts）
 *   <goalId>/replay.json  status.json  verify.json
 *   <goalId>/script.ts       游戏脚本：Claude 读局写的（src/script/game.ts）
 *   <goalId>/route.json      通关路线：人维护（让 Claude 读局整理），程序不生成也不删
 *
 * runs/<appId>/new/<时间>/   自动配置（new）的过程记录，不提交：打开游戏的截图、查到的资料
 * runs/<appId>/<goalId>/     原始局，不提交（大）
 *   demos/<时间>-run/        人类演示：程序永远不自动删
 *   train/<时间>/            一次训练（src/train/）：控制、迭代、验证都在这里
 *     control.json           控制：参数、预算、每轮每步的状态、停止原因
 *     round-<n>/practice/    迭代：练习局（开着回放跑，对不上才问 AI；逐步判定掌握没有）+ summary.json、report.html
 *     round-<n>/explore/     迭代：探索局（--explore N 才有：不回放，每步都问 AI）；以前的训练还有 selftest/（自测局）
 *     verify/                验证：训练结束后的验证局、summary.json、report.html
 *     report.html            训练报告
 *   sessions/<时间>-run|-verify/   正式运行（以前的摸底局也在这里）、单独跑的验证
 *   play/<时间>/             一次 play：每一局、summary.json、report.html；只留记录，不改任何东西（上线后反复跑就是线上回归）
 *   regress/<时间>/          以前的线上回归（npm run g -- regress，已并入 play）
 *
 * 生成知识用 demos/ 和所有训练里每一轮的练习局、探索局（见 build-knowledge.ts 的 collectRuns）；回放脚本每一步只用最近一次学到它的训练。
 */
import { join, resolve } from "node:path";

export const ROOT_DIR = resolve(import.meta.dirname, "..");
export const GAMES_DIR = join(ROOT_DIR, "games");
export const KNOWLEDGE_DIR = join(ROOT_DIR, "knowledge");
export const RUNS_DIR = join(ROOT_DIR, "runs");

export const gameYamlPath = (appId: string) => join(GAMES_DIR, `${appId}.yaml`);
export const gameHintsPath = (appId: string) => join(GAMES_DIR, `${appId}.hints.md`);
/** 新游戏 yaml 的模板 */
export const gameTemplatePath = join(GAMES_DIR, "_template.yaml");
/** 一次自动配置（new）的过程记录 */
export const newGameDir = (appId: string, ts: string) => join(RUNS_DIR, appId, "new", ts);

/** 游戏共用的知识 */
export const knowledgeDir = (appId: string) => join(KNOWLEDGE_DIR, appId);
/** 一个目标自己的知识：route.json、replay.json、status.json、verify.json */
export const goalKnowledgeDir = (appId: string, goalId: string) => join(KNOWLEDGE_DIR, appId, goalId);

/** demos：人类演示；train：训练；play：拿知识跑（npm run g -- play）；sessions：play --publish 和以前单独跑的局；regress：以前的线上回归 */
export type RunKind = "demos" | "train" | "play" | "sessions" | "regress";
export const runsDir = (appId: string, goalId: string, kind: RunKind) => join(RUNS_DIR, appId, goalId, kind);

/** 一次训练的目录 */
export const trainDir = (appId: string, goalId: string, ts: string) => join(runsDir(appId, goalId, "train"), ts);
export const roundDir = (train: string, round: number, part: RoundPart) => join(train, `round-${round}`, part);
/** 一轮里的局：practice 练习局；explore 探索局；selftest 以前的自测局 */
export type RoundPart = "practice" | "explore" | "selftest";
export const ROUND_PARTS: RoundPart[] = ["explore", "practice", "selftest"];
