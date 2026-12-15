import { describe, expect, it } from 'vitest';
import { calculateResizedDimensions, MAX_LONG_EDGE } from '../src/core/imageConverter';
import {
  applyFilmPixelEffects,
  buildFilmDecayProfile,
  describeFilmDecayProfile,
  type FilmDecayArchetype,
} from '../src/core/renderer';

/**
 * 単色 RGBA テスト用ピクセル配列を生成するヘルパー。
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
 * 左半分が純黒 (0,0,0)、右半分が純白 (255,255,255) の高コントラスト画像を生成する。
 */
function createSplitContrastPixels(width: number, height: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const halfX = Math.floor(width / 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const val = x < halfX ? 0 : 255;
      pixels[offset] = val;
      pixels[offset + 1] = val;
      pixels[offset + 2] = val;
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

/**
 * 縦方向のグラデーション（上暗・下明）＋横の帯を持つ画像を生成する。
 */
function createGradientPatternPixels(width: number, height: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const nx = x / Math.max(1, width - 1);
      const ny = y / Math.max(1, height - 1);
      pixels[offset] = Math.round(nx * 220 + 20);
      pixels[offset + 1] = Math.round(ny * 200 + 20);
      pixels[offset + 2] = Math.round(((x + y) % 16) * 14);
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

/**
 * ピクセル配列の平均輝度（BT.601）を左右半分それぞれについて算出する。
 */
function halfMeanLuminance(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): { left: number; right: number } {
  const halfX = Math.floor(width / 2);
  let leftSum = 0;
  let leftCount = 0;
  let rightSum = 0;
  let rightCount = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const luma =
        0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
      if (x < halfX) {
        leftSum += luma;
        leftCount += 1;
      } else {
        rightSum += luma;
        rightCount += 1;
      }
    }
  }

  return {
    left: leftSum / leftCount,
    right: rightSum / rightCount,
  };
}

/**
 * R チャンネルの分散（粒子ノイズのばらつき度合い）を算出するヘルパー。
 */
function varianceRed(pixels: Uint8ClampedArray): number {
  const count = Math.floor(pixels.length / 4);
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    sum += pixels[i * 4];
  }
  const mean = sum / count;
  let sqSum = 0;
  for (let i = 0; i < count; i += 1) {
    const diff = pixels[i * 4] - mean;
    sqSum += diff * diff;
  }
  return sqSum / count;
}

/**
 * 4種の崩壊アーキタイプそれぞれを代表するシードを探索するヘルパー。
 */
function findSeedsForAllArchetypes(): Record<FilmDecayArchetype, number> {
  const found: Partial<Record<FilmDecayArchetype, number>> = {};
  for (let i = 1; i <= 500; i += 1) {
    const seed = (i * 2654435761) >>> 0;
    const profile = buildFilmDecayProfile(seed);
    if (found[profile.archetype] === undefined) {
      found[profile.archetype] = seed;
    }
    if (
      found['burn-erosion'] !== undefined &&
      found['gravity-melt'] !== undefined &&
      found['memory-ghost'] !== undefined &&
      found['film-slip'] !== undefined
    ) {
      break;
    }
  }

  return {
    'burn-erosion': found['burn-erosion'] ?? 0,
    'gravity-melt': found['gravity-melt'] ?? 0,
    'memory-ghost': found['memory-ghost'] ?? 0,
    'film-slip': found['film-slip'] ?? 0,
  };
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

describe('buildFilmDecayProfile / describeFilmDecayProfile', () => {
  it('同一シードでは決定的に同じプロファイル・ラベルを返し、複数シードで4種の崩壊アーキタイプがすべて出現する', () => {
    expect(buildFilmDecayProfile(0x12345678)).toEqual(buildFilmDecayProfile(0x12345678));
    expect(describeFilmDecayProfile(0x12345678)).toBe(describeFilmDecayProfile(0x12345678));

    const archetypes = new Set<string>();
    const labels = new Set<string>();

    for (let i = 1; i <= 100; i += 1) {
      const seed = (i * 2654435761) >>> 0;
      const profile = buildFilmDecayProfile(seed);
      archetypes.add(profile.archetype);
      labels.add(describeFilmDecayProfile(seed));
    }

    expect(archetypes.has('burn-erosion')).toBe(true);
    expect(archetypes.has('gravity-melt')).toBe(true);
    expect(archetypes.has('memory-ghost')).toBe(true);
    expect(archetypes.has('film-slip')).toBe(true);
    expect(labels.size).toBeGreaterThanOrEqual(6);
  });
});

describe('applyFilmPixelEffects', () => {
  it('元配列を変更せず新しい Uint8ClampedArray を返し、アルファ値も保持する', () => {
    const source = createSolidPixels(8, 8, 120, 130, 140, 200);
    const snapshot = new Uint8ClampedArray(source);

    const result = applyFilmPixelEffects(source, 8, 8, { decay: 0.75, seed: 12345 });

    expect(result).not.toBe(source);
    expect(source).toEqual(snapshot);
    expect(result.length).toBe(source.length);
    for (let i = 3; i < result.length; i += 4) {
      expect(result[i]).toBe(200);
    }
  });

  it('4種すべてのアーキタイプで同一シード決定性を満たし、decay=0.65 でアーキタイプごとに異なる出力になる', () => {
    const seedsByArch = findSeedsForAllArchetypes();
    const source = createGradientPatternPixels(32, 32);

    const outputs = (Object.keys(seedsByArch) as FilmDecayArchetype[]).map((arch) => {
      const seed = seedsByArch[arch];
      const first = applyFilmPixelEffects(source, 32, 32, { decay: 0.65, seed });
      const second = applyFilmPixelEffects(source, 32, 32, { decay: 0.65, seed });
      expect(first).toEqual(second);
      return first;
    });

    for (let i = 0; i < outputs.length; i += 1) {
      for (let j = i + 1; j < outputs.length; j += 1) {
        expect(outputs[i]).not.toEqual(outputs[j]);
      }
    }
  });

  it('decay=1.0 の寿命到達時は4種すべてのアーキタイプで高コントラスト像が判別不能なレベルまで崩壊する', () => {
    const width = 32;
    const height = 32;
    const contrastSource = createSplitContrastPixels(width, height);

    const decayed0 = applyFilmPixelEffects(contrastSource, width, height, {
      decay: 0,
      seed: 101,
    });
    const luma0 = halfMeanLuminance(decayed0, width, height);
    expect(Math.abs(luma0.right - luma0.left)).toBeGreaterThan(180);

    const seedsByArch = findSeedsForAllArchetypes();
    for (const arch of Object.keys(seedsByArch) as FilmDecayArchetype[]) {
      const seed = seedsByArch[arch];
      const decayed1 = applyFilmPixelEffects(contrastSource, width, height, {
        decay: 1.0,
        seed,
      });
      const luma1 = halfMeanLuminance(decayed1, width, height);
      expect(Math.abs(luma1.right - luma1.left)).toBeLessThan(20);
      expect(varianceRed(decayed1)).toBeGreaterThan(5);
    }
  });

  it('burn-erosion は decay=0.6 時点で早期全焼せず未燃領域を残し、decay=1.0 で完全に燃え尽きる', () => {
    const width = 32;
    const height = 32;
    const contrastSource = createSplitContrastPixels(width, height);
    const burnSeed = findSeedsForAllArchetypes()['burn-erosion'];

    const mid = applyFilmPixelEffects(contrastSource, width, height, {
      decay: 0.6,
      seed: burnSeed,
    });
    const midLuma = halfMeanLuminance(mid, width, height);
    // 6回目（decay=0.6）では左右のコントラスト差がまだ大きく残っている
    expect(Math.abs(midLuma.right - midLuma.left)).toBeGreaterThan(40);

    const full = applyFilmPixelEffects(contrastSource, width, height, {
      decay: 1.0,
      seed: burnSeed,
    });
    const fullLuma = halfMeanLuminance(full, width, height);
    expect(Math.abs(fullLuma.right - fullLuma.left)).toBeLessThan(10);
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
