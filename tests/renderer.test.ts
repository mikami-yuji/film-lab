import { describe, expect, it } from 'vitest';
import { calculateResizedDimensions, MAX_LONG_EDGE } from '../src/core/imageConverter';
import { applyFilmPixelEffects } from '../src/core/renderer';

/**
 * 単色 RGBA テスト用ピクセル配列を生成するヘルパー。
 *
 * @param width 画像幅
 * @param height 画像高さ
 * @param r 赤成分 (0-255)
 * @param g 緑成分 (0-255)
 * @param b 青成分 (0-255)
 * @param a アルファ成分 (0-255)
 * @returns 生成された Uint8ClampedArray
 */
function createSolidPixels(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a: number = 255,
): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const offset = i * 4;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
    pixels[offset + 3] = a;
  }
  return pixels;
}

/**
 * ピクセル配列の平均 R/G/B 値を算出するヘルパー。
 *
 * @param pixels RGBA ピクセル配列
 * @returns 各チャンネルの平均値
 */
function averageRgb(pixels: Uint8ClampedArray): { r: number; g: number; b: number } {
  const count = Math.floor(pixels.length / 4);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 0; i < count; i += 1) {
    const offset = i * 4;
    sumR += pixels[offset];
    sumG += pixels[offset + 1];
    sumB += pixels[offset + 2];
  }
  return {
    r: sumR / count,
    g: sumG / count,
    b: sumB / count,
  };
}

/**
 * R チャンネルの分散（粒子ノイズのばらつき度合い）を算出するヘルパー。
 *
 * @param pixels RGBA ピクセル配列
 * @returns R チャンネルの分散値
 */
function varianceRed(pixels: Uint8ClampedArray): number {
  const count = Math.floor(pixels.length / 4);
  const { r: mean } = averageRgb(pixels);
  let sqSum = 0;
  for (let i = 0; i < count; i += 1) {
    const diff = pixels[i * 4] - mean;
    sqSum += diff * diff;
  }
  return sqSum / count;
}

describe('calculateResizedDimensions', () => {
  it('横長画像で長辺が 1400px を超える場合はアスペクト比を維持して縮小する', () => {
    expect(calculateResizedDimensions(2800, 1400)).toEqual({ width: 1400, height: 700 });
    expect(calculateResizedDimensions(4000, 3000)).toEqual({ width: 1400, height: 1050 });
  });

  it('縦長画像で長辺が 1400px を超える場合はアスペクト比を維持して縮小する', () => {
    expect(calculateResizedDimensions(1400, 2800)).toEqual({ width: 700, height: 1400 });
    expect(calculateResizedDimensions(3000, 4000)).toEqual({ width: 1050, height: 1400 });
  });

  it('正方形画像で 1400px を超える場合は 1400x1400 に縮小する', () => {
    expect(calculateResizedDimensions(2000, 2000)).toEqual({
      width: MAX_LONG_EDGE,
      height: MAX_LONG_EDGE,
    });
  });

  it('長辺が 1400px 以下の場合は元のサイズを維持する', () => {
    expect(calculateResizedDimensions(1400, 1000)).toEqual({ width: 1400, height: 1000 });
    expect(calculateResizedDimensions(800, 600)).toEqual({ width: 800, height: 600 });
    expect(calculateResizedDimensions(1400, 1400)).toEqual({ width: 1400, height: 1400 });
  });

  it('極端なアスペクト比でも短辺が 1px 未満にならない', () => {
    expect(calculateResizedDimensions(10000, 2)).toEqual({ width: 1400, height: 1 });
    expect(calculateResizedDimensions(2, 10000)).toEqual({ width: 1, height: 1400 });
  });

  it('不正なサイズ指定では例外を送出する', () => {
    expect(() => calculateResizedDimensions(0, 100)).toThrow();
    expect(() => calculateResizedDimensions(100, -10)).toThrow();
    expect(() => calculateResizedDimensions(Number.NaN, 100)).toThrow();
    expect(() => calculateResizedDimensions(100, 100, 0)).toThrow();
  });
});

describe('applyFilmPixelEffects', () => {
  it('元配列を変更せず新しい Uint8ClampedArray を返し、アルファ値も保持する', () => {
    const source = createSolidPixels(4, 4, 120, 130, 140, 200);
    const snapshot = new Uint8ClampedArray(source);

    const result = applyFilmPixelEffects(source, 4, 4, { decay: 0.75, seed: 12345 });

    expect(result).not.toBe(source);
    expect(source).toEqual(snapshot);
    expect(result.length).toBe(source.length);
    for (let i = 3; i < result.length; i += 4) {
      expect(result[i]).toBe(200);
    }
  });

  it('同一シード・同一劣化度で決定的に完全に同じ結果を返す', () => {
    const source = createSolidPixels(16, 16, 128, 128, 128, 255);

    const first = applyFilmPixelEffects(source, 16, 16, { decay: 0.6, seed: 0xdeadbeef });
    const second = applyFilmPixelEffects(source, 16, 16, { decay: 0.6, seed: 0xdeadbeef });
    const otherSeed = applyFilmPixelEffects(source, 16, 16, { decay: 0.6, seed: 0xcafebabe });

    expect(first).toEqual(second);
    expect(first).not.toEqual(otherSeed);
  });

  it('decay=0 と decay=1 で黒浮き・白沈み・黄ばみ・粒子ノイズが期待どおり進行する', () => {
    // 黒浮き検証（純黒画像）
    const blackSource = createSolidPixels(20, 20, 0, 0, 0, 255);
    const blackDecay0 = applyFilmPixelEffects(blackSource, 20, 20, { decay: 0, seed: 42 });
    const blackDecay1 = applyFilmPixelEffects(blackSource, 20, 20, { decay: 1, seed: 42 });
    const blackAvg0 = averageRgb(blackDecay0);
    const blackAvg1 = averageRgb(blackDecay1);

    expect(blackAvg1.r).toBeGreaterThan(blackAvg0.r + 20);
    expect(blackAvg1.g).toBeGreaterThan(blackAvg0.g + 20);
    expect(blackAvg1.b).toBeGreaterThan(blackAvg0.b + 5);

    // 白沈み検証（純白画像）
    const whiteSource = createSolidPixels(20, 20, 255, 255, 255, 255);
    const whiteDecay0 = applyFilmPixelEffects(whiteSource, 20, 20, { decay: 0, seed: 42 });
    const whiteDecay1 = applyFilmPixelEffects(whiteSource, 20, 20, { decay: 1, seed: 42 });
    const whiteAvg0 = averageRgb(whiteDecay0);
    const whiteAvg1 = averageRgb(whiteDecay1);

    expect(whiteAvg1.b).toBeLessThan(whiteAvg0.b - 15);
    expect(whiteAvg1.g).toBeLessThan(whiteAvg0.g);

    // 黄ばみ＆粒子ノイズ検証（ニュートラルグレー画像）
    const graySource = createSolidPixels(32, 32, 128, 128, 128, 255);
    const grayDecay0 = applyFilmPixelEffects(graySource, 32, 32, { decay: 0, seed: 777 });
    const grayDecay1 = applyFilmPixelEffects(graySource, 32, 32, { decay: 1, seed: 777 });

    const grayAvg0 = averageRgb(grayDecay0);
    const grayAvg1 = averageRgb(grayDecay1);

    // 経年劣化後は R > G > B の暖色・黄ばみシフトがより強くなる
    expect(grayAvg1.r - grayAvg1.b).toBeGreaterThan(grayAvg0.r - grayAvg0.b + 15);
    expect(grayAvg1.r).toBeGreaterThan(grayAvg1.g);
    expect(grayAvg1.g).toBeGreaterThan(grayAvg1.b);

    // 同一単色入力に対して decay=0 は分散 0、decay=1 は粒子ノイズによる分散が生じる
    expect(varianceRed(grayDecay0)).toBe(0);
    expect(varianceRed(grayDecay1)).toBeGreaterThan(40);
  });

  it('範囲外の decay 値も [0, 1] にクランプして安全に処理する', () => {
    const source = createSolidPixels(8, 8, 100, 100, 100, 255);

    const neg = applyFilmPixelEffects(source, 8, 8, { decay: -0.5, seed: 99 });
    const zero = applyFilmPixelEffects(source, 8, 8, { decay: 0, seed: 99 });
    const over = applyFilmPixelEffects(source, 8, 8, { decay: 2.5, seed: 99 });
    const one = applyFilmPixelEffects(source, 8, 8, { decay: 1, seed: 99 });

    expect(neg).toEqual(zero);
    expect(over).toEqual(one);
  });
});
