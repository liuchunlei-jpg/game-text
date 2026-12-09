import { readFile } from "node:fs/promises";
import sharp from "sharp";

/** 指纹边长：16×16 = 256 位 */
const SIDE = 16;
export const HASH_BITS = SIDE * SIDE;

/**
 * 画面指纹（dHash）：整张截图缩成 17×16 灰度图，每行相邻像素比较亮暗，得到 256 位，十六进制存。
 * 同一界面的不同帧（动画、数字变化）指纹很接近；不同界面差得远。和画面内容无关，不依赖引擎。
 * 以前左右各裁掉 6%（去掉贴边的平台浮层），2026-12-09 实测裁不裁区分能力一样，去掉了。
 */
export async function dhash(png: Buffer): Promise<string> {
  const px = await sharp(png)
    .greyscale()
    .resize(SIDE + 1, SIDE, { fit: "fill" })
    .raw()
    .toBuffer();
  let hex = "";
  let nibble = 0;
  let n = 0;
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const i = y * (SIDE + 1) + x;
      nibble = (nibble << 1) | (px[i] < px[i + 1] ? 1 : 0);
      if (++n % 4 === 0) {
        hex += nibble.toString(16);
        nibble = 0;
      }
    }
  }
  return hex;
}

/**
 * 存档里某一步截图的指纹。生成知识时用它重新算，不用存档 json 里记的 hash：
 * 指纹算法改了以后，用旧的局重新生成一次就行，不用改存档。
 */
export async function dhashFile(png: string): Promise<string> {
  return dhash(await readFile(png));
}

const POP = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** 两个指纹不同的位数（0～256） */
export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += POP[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
  return d;
}
