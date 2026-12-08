/**
 * 第 3 步（离线）：对已有截图调用一次 Claude，打印它的理解和建议动作，画标注图。不操作游戏。
 *
 * 用法：
 *   npx tsx src/think.ts goals/arifure-mvp.yaml 截图1.png [截图2.png ...]
 *
 * 结果在 sessions/<时间>-think/：NNNN.think.png（蓝点 = 认出的元素，红圈 = 建议动作）、NNNN.json。
 */
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { decide, formatDecision, makeBackend } from "./brain.js";
import { loadConfig } from "./config.js";
import { drawDecision } from "./frames.js";

const AGENT_DIR = resolve(import.meta.dirname, "..");
try {
  process.loadEnvFile(join(AGENT_DIR, ".env"));
} catch {}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function main() {
  const [configPath, ...images] = process.argv.slice(2);
  if (!configPath || images.length === 0) {
    console.error("用法：npx tsx src/think.ts <goal.yaml> <截图.png> [...]");
    process.exit(1);
  }
  const config = await loadConfig(configPath);
  const backend = makeBackend(config);
  const outDir = join(AGENT_DIR, "sessions", `${timestamp()}-think`);
  await mkdir(outDir, { recursive: true });

  let totalCost = 0;
  for (const [i, img] of images.entries()) {
    const name = String(i + 1).padStart(4, "0");
    const png = await readFile(img);
    const { width = 0, height = 0 } = await sharp(png).metadata();
    console.log(`\n━━ ${name}  ${img}`);
    try {
      const d = await decide(backend, config, png);
      totalCost += d.usage.costUsd;
      console.log(formatDecision(d));
      await copyFile(img, join(outDir, `${name}.png`));
      const marked = await drawDecision(png, width, height, d.step.elements, d.step.action);
      await writeFile(join(outDir, `${name}.think.png`), marked);
      await writeFile(join(outDir, `${name}.json`), JSON.stringify({ image: img, backend: backend.name, ...d }, null, 2));
    } catch (err) {
      console.log(`出错：${(err as Error).message}`);
    }
  }
  console.log(`\n共 ${images.length} 张，等价 $${totalCost.toFixed(4)}。结果在 ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
