/**
 * 并行多试（attempts.ts）的子进程：在一份独立的副本里修一条漏洞，结果写到 job.out。
 * 这个文件是从副本里的 src/ 跑的，所以 ROOT_DIR、autoscripts/ 都是副本的；runs/ 是链回原处的。
 */
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { llmFromEnv } from "../llm/client.js";
import { goalScriptDir } from "../paths.js";
import { fixHole, type TrainCtx } from "./fix.js";
import type { Hole } from "./holes.js";

export interface AttemptJob {
  app: string;
  goal: string;
  runDirs: string[];
  demos: string[];
  hole: Hole;
  transcript: string;
  maxTurns: number;
  maxCostUsd: number;
  previous: string[];
  /** 结果（FixOutcome 的 JSON）写到这里 */
  out: string;
}

const job = JSON.parse(await readFile(process.argv[2], "utf8")) as AttemptJob;
const planFile = join(goalScriptDir(job.app, job.goal), "plan.json");
const ctx: TrainCtx = {
  app: job.app,
  goal: job.goal,
  runDirs: job.runDirs,
  demos: job.demos,
  planFile: (await access(planFile).then(
    () => true,
    () => false,
  ))
    ? planFile
    : null,
};
const outcome = await fixHole({
  ctx,
  hole: job.hole,
  llm: llmFromEnv(),
  config: await loadConfig(job.app, job.goal),
  transcript: job.transcript,
  maxTurns: job.maxTurns,
  maxCostUsd: job.maxCostUsd,
  previous: job.previous,
});
await writeFile(job.out, JSON.stringify(outcome));
process.exit(0);
