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
 *   pretrain/<时间>-run/     预训练局：每次预训练这个目标时清空重跑
 *   sessions/<时间>-run|-verify/   摸底、正式运行、验证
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

/** demos：人类演示；pretrain：预训练局；sessions：摸底、正式运行、验证 */
export type RunKind = "demos" | "pretrain" | "sessions";
export const RUN_KINDS: RunKind[] = ["demos", "pretrain", "sessions"];
export const runsDir = (appId: string, goalId: string, kind: RunKind) => join(RUNS_DIR, appId, goalId, kind);
