/**
 * 存储路径，按生命周期分三处：
 *
 * games/                     人写的，提交
 *   <appId>.yaml             测什么：网址、目标、成功条件、上限
 *   <appId>.hints.md         怎么玩：给 AI 的提示，带来源
 *
 * knowledge/<appId>/         程序生成的，提交（小，可以从局重新生成）
 *   manifest.json  screens.json  transitions.json  facts.json
 *   suggestions.md  suggested.yaml  suggested.hints.md
 *   <goalId>/route.json  replay.json  status.json  verify.json
 *
 * runs/<appId>/<goalId>/     原始局，不提交（大）
 *   demos/<时间>-run/        人类演示：程序永远不自动删
 *   train/<时间>/            一次训练（src/train/）：控制、迭代、验证都在这里
 *     control.json           控制：参数、预算、每轮每步的状态、停止原因
 *     round-<n>/explore/     迭代：探索局（已掌握的步骤回放，其余问 AI）
 *     round-<n>/selftest/    迭代：自测局（按验证的方式跑，逐步判定掌握没有）
 *     verify/                验证：训练结束后的验证局、summary.json、report.html
 *     report.html            训练报告
 *   sessions/<时间>-run|-verify/   正式运行（以前的摸底局也在这里）、单独跑的验证
 *   regress/<时间>/          一次线上回归（上线后）：每一局、summary.json、report.html；只留记录，不改任何东西
 *
 * 生成知识用 demos/ 和所有训练里每一轮的探索局、自测局（见 build-knowledge.ts 的 collectRuns）；回放脚本每一步只用最近一次学到它的训练。
 */
import { join, resolve } from "node:path";

export const ROOT_DIR = resolve(import.meta.dirname, "..");
export const GAMES_DIR = join(ROOT_DIR, "games");
export const KNOWLEDGE_DIR = join(ROOT_DIR, "knowledge");
export const RUNS_DIR = join(ROOT_DIR, "runs");

export const gameYamlPath = (appId: string) => join(GAMES_DIR, `${appId}.yaml`);
export const gameHintsPath = (appId: string) => join(GAMES_DIR, `${appId}.hints.md`);

/** 游戏共用的知识 */
export const knowledgeDir = (appId: string) => join(KNOWLEDGE_DIR, appId);
/** 一个目标自己的知识：route.json、replay.json、status.json、verify.json */
export const goalKnowledgeDir = (appId: string, goalId: string) => join(KNOWLEDGE_DIR, appId, goalId);

/** demos：人类演示；train：训练；sessions：正式运行、单独跑的验证；regress：线上回归 */
export type RunKind = "demos" | "train" | "sessions" | "regress";
export const runsDir = (appId: string, goalId: string, kind: RunKind) => join(RUNS_DIR, appId, goalId, kind);

/** 一次训练的目录 */
export const trainDir = (appId: string, goalId: string, ts: string) => join(runsDir(appId, goalId, "train"), ts);
export const roundDir = (train: string, round: number, part: "explore" | "selftest") => join(train, `round-${round}`, part);
