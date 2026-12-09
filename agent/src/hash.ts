import sharp from "sharp";

/** 指纹边长：16×16 = 256 位 */
const SIDE = 16;
/** 左右各裁掉的比例：去掉窄边和贴边的平台浮层（Q 版小人），只看游戏内容 */
const CROP_X = 0.06;
export const HASH_BITS = SIDE * SIDE;

/**
 * 画面指纹（dHash）：缩成 17×16 灰度图，每行相邻像素比较亮暗，得到 256 位，十六进制存。
 * 同一界面的不同帧（动画、数字变化）指纹很接近；不同界面差得远。和画面内容无关，不依赖引擎。
 */
export async function dhash(png: Buffer): Promise<string> {
  const img = sharp(png);
  const { width = 0, height = 0 } = await img.metadata();
  const left = Math.round(width * CROP_X);
  const px = await img
    .extract({ left, top: 0, width: Math.max(1, width - 2 * left), height })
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

const POP = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** 两个指纹不同的位数（0～256） */
export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += POP[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
  return d;
}
