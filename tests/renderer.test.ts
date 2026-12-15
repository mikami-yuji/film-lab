import { describe, expect, it } from 'vitest';
import { calculateResizedDimensions, MAX_LONG_EDGE } from '../src/core/imageConverter';
import { applyFilmPixelEffects } from '../src/core/renderer';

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
 * 指定された正規化座標 (nx, ny) の RGB 値を取得する。
 */
function samplePixelRgb(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  nx: number,
  ny: number,
): { r: number; g: number; b: number } {
  const x = Math.min(width - 1, Math.max(0, Math.round(nx * (width - 1))));
  const y = Math.min(height - 1, Math.max(0, Math.round(ny * (height - 1))));
  const offset = (y * width + x) * 4;
  return {
    r: pixels[offset],
    g: pixels[offset + 1],
    b: pixels[offset + 2],
  };
}

/**
 * R/G/B チャンネル間の最大差分の平均（彩度の指標）を算出する。
 */
function meanChromaSpread(pixels: Uint8ClampedArray): number {
  const count = Math.floor(pixels.length / 4);
  let sumSpread = 0;
  for (let i = 0; i < count; i += 1) {
    const off = i * 4;
    const r = pixels[off];
    const g = pixels[off + 1];
    const b = pixels[off + 2];
    sumSpread += Math.max(r, g, b) - Math.min(r, g, b);
  }
  return sumSpread / count;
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
  it('decay=0（1回目）では元画像とピクセル単位で完全に一致し、元配列を破壊しない', () => {
    const source = createSolidPixels(8, 8, 42, 137, 219, 200);
    const snapshot = new Uint8ClampedArray(source);

    const result = applyFilmPixelEffects(source, 8, 8, { decay: 0, seed: 12345 });

    expect(result).not.toBe(source);
    expect(source).toEqual(snapshot);
    expect(result).toEqual(source);
  });

  it('元配列を変更せずアルファ値を保持し、同一入力に対して決定的に同じ結果を返す', () => {
    const source = createSolidPixels(16, 16, 120, 160, 200, 185);
    const snapshot = new Uint8ClampedArray(source);

    const first = applyFilmPixelEffects(source, 16, 16, {
      decay: 0.55,
      seed: 0xdeadbeef,
      viewCount: 6,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 2 }],
    });
    const second = applyFilmPixelEffects(source, 16, 16, {
      decay: 0.55,
      seed: 0xdeadbeef,
      viewCount: 6,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 2 }],
    });

    expect(source).toEqual(snapshot);
    expect(first).toEqual(second);
    for (let i = 3; i < first.length; i += 4) {
      expect(first[i]).toBe(185);
    }
  });

  it('色から先に忘れる：decay が進むほど鮮やかな色の彩度が抜けてモノクロ〜淡色へ近づく', () => {
    const vividRed = createSolidPixels(16, 16, 230, 30, 40, 255);

    const spread0 = meanChromaSpread(
      applyFilmPixelEffects(vividRed, 16, 16, { decay: 0, seed: 100 })
    );
    const spreadMid = meanChromaSpread(
      applyFilmPixelEffects(vividRed, 16, 16, { decay: 0.4, seed: 100 })
    );
    const spreadLate = meanChromaSpread(
      applyFilmPixelEffects(vividRed, 16, 16, { decay: 0.75, seed: 100 })
    );

    expect(spread0).toBeGreaterThan(180);
    expect(spreadMid).toBeLessThan(spread0 * 0.55);
    expect(spreadLate).toBeLessThan(spreadMid * 0.45);
  });

  it('decay=1.0（10回目）で淡い白っぽい地色へ溶け、左右の白黒像が判別不能になる', () => {
    const width = 32;
    const height = 32;
    const contrastSource = createSplitContrastPixels(width, height);

    const decayed0 = applyFilmPixelEffects(contrastSource, width, height, {
      decay: 0,
      seed: 42,
    });
    const luma0 = halfMeanLuminance(decayed0, width, height);
    expect(Math.abs(luma0.right - luma0.left)).toBeGreaterThan(240);

    const decayed1 = applyFilmPixelEffects(contrastSource, width, height, {
      decay: 1.0,
      seed: 42,
      viewCount: 10,
      touchMarks: [{ x: 0.3, y: 0.5, atView: 3 }],
    });
    const luma1 = halfMeanLuminance(decayed1, width, height);

    // 淡い白っぽい地色（高輝度 > 225）へ溶け、左右の輝度差はほぼ消失する
    expect(luma1.left).toBeGreaterThan(225);
    expect(luma1.right).toBeGreaterThan(225);
    expect(Math.abs(luma1.right - luma1.left)).toBeLessThan(10);
  });

  it('touchMarks が指定されると触れた座標周辺が擦れて白く明るくなる', () => {
    const width = 32;
    const height = 32;
    const darkSource = createSolidPixels(width, height, 40, 45, 55, 255);

    const withoutTouch = applyFilmPixelEffects(darkSource, width, height, {
      decay: 0.45,
      seed: 99,
      viewCount: 5,
    });
    const withTouch = applyFilmPixelEffects(darkSource, width, height, {
      decay: 0.45,
      seed: 99,
      viewCount: 5,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 2 }],
    });

    const centerNoTouch = samplePixelRgb(withoutTouch, width, height, 0.5, 0.5);
    const centerTouched = samplePixelRgb(withTouch, width, height, 0.5, 0.5);
    const cornerTouched = samplePixelRgb(withTouch, width, height, 0.02, 0.02);

    // 触れた中心は未接触時より大きく白く擦り切れており、離れた四隅は影響を受けない
    expect(centerTouched.r).toBeGreaterThan(centerNoTouch.r + 45);
    expect(centerTouched.r).toBeGreaterThan(cornerTouched.r + 45);
  });

  it('decay=0（1回目）で touchMarks がある場合、触れた箇所だけ時間が先に進み、複数回触れるとさらに薄れ、触れていない場所は元画像と完全一致する', () => {
    const width = 32;
    const height = 32;
    const vividSource = createSolidPixels(width, height, 60, 120, 220, 255);

    const onceTouched = applyFilmPixelEffects(vividSource, width, height, {
      decay: 0,
      seed: 123,
      viewCount: 1,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 1 }],
    });
    const thriceTouched = applyFilmPixelEffects(vividSource, width, height, {
      decay: 0,
      seed: 123,
      viewCount: 1,
      touchMarks: [
        { x: 0.5, y: 0.5, atView: 1 },
        { x: 0.5, y: 0.5, atView: 1 },
        { x: 0.5, y: 0.5, atView: 1 },
      ],
    });

    const centerOnce = samplePixelRgb(onceTouched, width, height, 0.5, 0.5);
    const centerThrice = samplePixelRgb(thriceTouched, width, height, 0.5, 0.5);
    const cornerOnce = samplePixelRgb(onceTouched, width, height, 0.02, 0.02);

    const origSpread = 220 - 60;
    const onceSpread =
      Math.max(centerOnce.r, centerOnce.g, centerOnce.b) -
      Math.min(centerOnce.r, centerOnce.g, centerOnce.b);
    const thriceSpread =
      Math.max(centerThrice.r, centerThrice.g, centerThrice.b) -
      Math.min(centerThrice.r, centerThrice.g, centerThrice.b);

    // 触れた中心は彩度が落ちて時間が進み、複数回触れるとさらに薄れて淡色化する
    expect(onceSpread).toBeLessThan(origSpread - 20);
    expect(thriceSpread).toBeLessThan(onceSpread);
    expect(centerThrice.r).toBeGreaterThan(centerOnce.r);

    // 触れていない遠方は全体劣化ゼロ（元画像 RGB と完全一致）
    expect(cornerOnce).toEqual({ r: 60, g: 120, b: 220 });
  });

  it('softSourcePixels が渡された場合、触れた箇所だけぼけピクセルが混ざり、触れていない箇所は元ピクセルが保たれる', () => {
    const width = 32;
    const height = 32;
    const sharpSource = createSolidPixels(width, height, 30, 60, 90, 255);
    const softSource = createSolidPixels(width, height, 210, 210, 210, 255);

    const blended = applyFilmPixelEffects(sharpSource, width, height, {
      decay: 0,
      seed: 456,
      viewCount: 1,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 1 }],
      softSourcePixels: softSource,
    });

    const center = samplePixelRgb(blended, width, height, 0.5, 0.5);
    const corner = samplePixelRgb(blended, width, height, 0.02, 0.02);

    expect(center.r).toBeGreaterThan(75);
    expect(corner).toEqual({ r: 30, g: 60, b: 90 });
  });

  it('輝度追従：同じ接触条件でも明るい色の方が暗い色より強く時間進行（彩度低下）する', () => {
    const width = 32;
    const height = 32;
    const brightSource = createSolidPixels(width, height, 200, 120, 60, 255);
    const darkSource = createSolidPixels(width, height, 50, 30, 15, 255);

    const brightAfter = applyFilmPixelEffects(brightSource, width, height, {
      decay: 0,
      seed: 321,
      viewCount: 1,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 1 }],
    });
    const darkAfter = applyFilmPixelEffects(darkSource, width, height, {
      decay: 0,
      seed: 321,
      viewCount: 1,
      touchMarks: [{ x: 0.5, y: 0.5, atView: 1 }],
    });

    const bRgb = samplePixelRgb(brightAfter, width, height, 0.5, 0.5);
    const dRgb = samplePixelRgb(darkAfter, width, height, 0.5, 0.5);

    const brightRetention =
      (Math.max(bRgb.r, bRgb.g, bRgb.b) - Math.min(bRgb.r, bRgb.g, bRgb.b)) / (200 - 60);
    const darkRetention =
      (Math.max(dRgb.r, dRgb.g, dRgb.b) - Math.min(dRgb.r, dRgb.g, dRgb.b)) / (50 - 15);

    // 明るい側の方が彩度残存率が低い（＝より早く時間が進み、影は遅れて名残を残す）
    expect(brightRetention).toBeLessThan(darkRetention);
  });

  it('newTouchStartIndex と newTouchIntensityScale で新規接触点のみ段階進行し、既存接触点は変わらない', () => {
    const width = 32;
    const height = 32;
    const source = createSolidPixels(width, height, 50, 140, 210, 255);
    const marks = [
      { x: 0.15, y: 0.5, atView: 1 },
      { x: 0.85, y: 0.5, atView: 1 },
    ];

    const baseOnly = applyFilmPixelEffects(source, width, height, {
      decay: 0,
      seed: 777,
      viewCount: 1,
      touchMarks: [marks[0]],
    });
    const midTransition = applyFilmPixelEffects(source, width, height, {
      decay: 0,
      seed: 777,
      viewCount: 1,
      touchMarks: marks,
      newTouchStartIndex: 1,
      newTouchIntensityScale: 0.45,
    });
    const fullTransition = applyFilmPixelEffects(source, width, height, {
      decay: 0,
      seed: 777,
      viewCount: 1,
      touchMarks: marks,
      newTouchStartIndex: 1,
      newTouchIntensityScale: 1.0,
    });

    // 既存点 (0.15, 0.5) は一切揺れない
    expect(samplePixelRgb(midTransition, width, height, 0.15, 0.5)).toEqual(
      samplePixelRgb(baseOnly, width, height, 0.15, 0.5)
    );
    expect(samplePixelRgb(fullTransition, width, height, 0.15, 0.5)).toEqual(
      samplePixelRgb(baseOnly, width, height, 0.15, 0.5)
    );

    // 新規点 (0.85, 0.5) だけが 0 -> 0.45 -> 1.0 と段階的に明るくなり薄れる
    const rightBase = samplePixelRgb(baseOnly, width, height, 0.85, 0.5);
    const rightMid = samplePixelRgb(midTransition, width, height, 0.85, 0.5);
    const rightFull = samplePixelRgb(fullTransition, width, height, 0.85, 0.5);
    expect(rightMid.r).toBeGreaterThan(rightBase.r);
    expect(rightFull.r).toBeGreaterThan(rightMid.r);
  });

  it('範囲外の decay 値も [0, 1] にクランプして安全に処理する', () => {
    const source = createSolidPixels(8, 8, 100, 120, 140, 255);

    const neg = applyFilmPixelEffects(source, 8, 8, { decay: -0.5, seed: 99 });
    const zero = applyFilmPixelEffects(source, 8, 8, { decay: 0, seed: 99 });
    const over = applyFilmPixelEffects(source, 8, 8, { decay: 2.5, seed: 99 });
    const one = applyFilmPixelEffects(source, 8, 8, { decay: 1, seed: 99 });

    expect(neg).toEqual(zero);
    expect(over).toEqual(one);
  });
});
