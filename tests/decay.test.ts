/**
 * 経年劣化計算および 32bit 決定性 PRNG のユニットテスト。
 */

import { describe, expect, it, vi } from 'vitest';
import { calculateDecay, calculateElapsedDays, estimateRemainingViews } from '../src/core/decay';
import { createPrng, generateRandomSeed, nextUint32 } from '../src/core/prng';

describe('decay', () => {
  it('経過日数をミリ秒差分から正確に計算する', () => {
    const baseTime = 1_700_000_000_000;
    const oneDayMs = 86_400_000;

    expect(calculateElapsedDays(baseTime, baseTime)).toBe(0);
    expect(calculateElapsedDays(baseTime, baseTime + oneDayMs)).toBe(1);
    expect(calculateElapsedDays(baseTime, baseTime + oneDayMs * 10.5)).toBeCloseTo(10.5, 10);
  });

  it('未来日時（端末時計ズレ）の場合は elapsedDays が 0 になる', () => {
    const now = 1_700_000_000_000;
    const futureCreatedAt = now + 86_400_000 * 3;

    expect(calculateElapsedDays(futureCreatedAt, now)).toBe(0);

    const metrics = calculateDecay(0, futureCreatedAt, now);
    expect(metrics.elapsedDays).toBe(0);
    expect(metrics.decay).toBe(0);
    expect(metrics.decayPercent).toBe(0);
  });

  it('非有限値（NaN / Infinity）が渡されてもクラッシュせず安全に 0 を返す', () => {
    expect(calculateElapsedDays(Number.NaN, 1_700_000_000_000)).toBe(0);
    expect(calculateElapsedDays(1_700_000_000_000, Number.POSITIVE_INFINITY)).toBe(0);
    expect(calculateElapsedDays(Number.NEGATIVE_INFINITY, Number.NaN)).toBe(0);

    const metrics = calculateDecay(Number.NaN, Number.NaN, Number.NaN);
    expect(metrics.elapsedDays).toBe(0);
    expect(metrics.decay).toBe(0);
    expect(metrics.decayPercent).toBe(0);
  });

  it('1回目（viewCount <= 1）は経過日数にかかわらず劣化なし、2回目から劣化し10回目で100%に到達する', () => {
    const created = 1_700_000_000_000;
    const tenDaysLater = created + 86_400_000 * 10;

    // 0回・1回は 10 日経過していても完全無劣化（0%）
    expect(calculateDecay(0, created, tenDaysLater).decay).toBe(0);
    expect(calculateDecay(1, created, tenDaysLater).decay).toBe(0);
    expect(calculateDecay(1, created, tenDaysLater).decayPercent).toBe(0);

    // 2回目（経過 0 日）で 1/9 の劣化が始まる
    const secondView = calculateDecay(2, created, created);
    expect(secondView.decay).toBeCloseTo(1 / 9, 10);
    expect(secondView.decayPercent).toBe(11);

    // 5回目（effective=4） + 10日 -> 4/9 + 10 * 0.015
    const metrics = calculateDecay(5, created, tenDaysLater);
    expect(metrics.elapsedDays).toBe(10);
    expect(metrics.decay).toBeCloseTo(4 / 9 + 0.15, 10);
    expect(metrics.decayPercent).toBe(Math.round((4 / 9 + 0.15) * 100));

    // 10回目（経過 0 日）でちょうど 1.0（100%）に到達する
    const atLimit = calculateDecay(10, created, created);
    expect(atLimit.decay).toBe(1.0);
    expect(atLimit.decayPercent).toBe(100);
  });

  it('劣化度は 1.0（100%）を上限とし、負の閲覧回数は 0 として扱う', () => {
    const created = 1_700_000_000_000;
    const hundredDaysLater = created + 86_400_000 * 100;

    const maxed = calculateDecay(50, created, hundredDaysLater);
    expect(maxed.decay).toBe(1.0);
    expect(maxed.decayPercent).toBe(100);

    const negativeView = calculateDecay(-10, created, created);
    expect(negativeView.decay).toBe(0);
    expect(negativeView.decayPercent).toBe(0);
  });
});

describe('prng', () => {
  it('nextUint32 が 32bit LCG の規定式どおりに決定的な値を返す', () => {
    const s0 = 123456789;
    const expected1 = (Math.imul(s0, 1664525) + 1013904223) >>> 0;
    const s1 = nextUint32(s0);
    expect(s1).toBe(expected1);
    expect(Number.isInteger(s1)).toBe(true);
    expect(s1).toBeGreaterThanOrEqual(0);
    expect(s1).toBeLessThanOrEqual(0xffffffff);

    // 大きな 32bit 乗算でも精度落ちせず再現すること
    const largeState = 0xffffffff;
    const expectedLarge = (Math.imul(largeState, 1664525) + 1013904223) >>> 0;
    expect(nextUint32(largeState)).toBe(expectedLarge);
  });

  it('createPrng は同一シードで完全に同一の [0, 1) 乱数列を生成する', () => {
    const rngA = createPrng(0xdeadbeef);
    const rngB = createPrng(0xdeadbeef);
    const rngOther = createPrng(0x12345678);

    const seqA: number[] = [];
    const seqB: number[] = [];
    const seqOther: number[] = [];

    for (let i = 0; i < 32; i += 1) {
      const a = rngA();
      const b = rngB();
      const c = rngOther();
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThan(1);
      seqA.push(a);
      seqB.push(b);
      seqOther.push(c);
    }

    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqOther);
  });

  it('generateRandomSeed は 32bit 符号なし整数を返し、crypto 非対応時もフォールバックする', () => {
    const seed = generateRandomSeed();
    expect(Number.isInteger(seed)).toBe(true);
    expect(seed).toBeGreaterThanOrEqual(0);
    expect(seed).toBeLessThanOrEqual(0xffffffff);

    const cryptoSpy = vi.spyOn(globalThis, 'crypto', 'get').mockReturnValue(undefined as unknown as Crypto);
    try {
      const fallbackSeed = generateRandomSeed();
      expect(Number.isInteger(fallbackSeed)).toBe(true);
      expect(fallbackSeed).toBeGreaterThanOrEqual(0);
      expect(fallbackSeed).toBeLessThanOrEqual(0xffffffff);
    } finally {
      cryptoSpy.mockRestore();
    }
  });
});

describe('estimateRemainingViews', () => {
  it('劣化度に応じた残り閲覧回数の目安を正しく算出する', () => {
    expect(estimateRemainingViews(0)).toBe(9);
    expect(estimateRemainingViews(8 / 9)).toBe(1);
    expect(estimateRemainingViews(0.95)).toBe(1);
    expect(estimateRemainingViews(1)).toBe(0);
  });

  it('範囲外や非有限値（NaN 等）でも安全にクランプして算出する', () => {
    expect(estimateRemainingViews(-0.5)).toBe(9);
    expect(estimateRemainingViews(1.5)).toBe(0);
    expect(estimateRemainingViews(Number.NaN)).toBe(9);
    expect(estimateRemainingViews(Number.POSITIVE_INFINITY)).toBe(9);
  });
});
