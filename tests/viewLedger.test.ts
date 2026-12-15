/**
 * localStorage フィルム閲覧台帳のユニットテスト。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildFilmFingerprint,
  getRecordedTouchMarks,
  getRecordedViewCount,
  recordFilmTouchMark,
  recordFilmTouchMarks,
  recordFilmViewCount,
} from '../src/io/viewLedger';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length(): number {
      return store.size;
    },
    clear: (): void => {
      store.clear();
    },
    getItem: (key: string): string | null => store.get(key) ?? null,
    key: (index: number): string | null => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string): void => {
      store.delete(key);
    },
    setItem: (key: string, value: string): void => {
      store.set(key, value);
    },
  };
}

describe('viewLedger', () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: createMemoryStorage(),
    });
  });

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it('未記録のフィルムは 0 を返し、記録後は最大値を保持し、異なる指紋は独立する', () => {
    const createdAt = 1_700_000_000_000;
    const seedA = 0x11112222;
    const seedB = 0x33334444;

    expect(buildFilmFingerprint(createdAt, seedA)).toBe('1700000000000:286335522');
    expect(getRecordedViewCount(createdAt, seedA)).toBe(0);

    expect(recordFilmViewCount(createdAt, seedA, 3)).toBe(3);
    expect(getRecordedViewCount(createdAt, seedA)).toBe(3);

    // 小さい値で上書きしようとしても大きい方（3）が維持される
    expect(recordFilmViewCount(createdAt, seedA, 1)).toBe(3);
    expect(getRecordedViewCount(createdAt, seedA)).toBe(3);

    // 別シードのフィルムは独立している
    expect(getRecordedViewCount(createdAt, seedB)).toBe(0);
    expect(recordFilmViewCount(createdAt, seedB, 9)).toBe(9);
    expect(getRecordedViewCount(createdAt, seedA)).toBe(3);
    expect(getRecordedViewCount(createdAt, seedB)).toBe(9);
  });

  it('500件を超えた場合は上限内にトリムされる', () => {
    for (let i = 0; i < 510; i += 1) {
      recordFilmViewCount(1_700_000_000_000 + i, i + 1, i);
    }

    const raw = globalThis.localStorage.getItem('film-lab:view-ledger:v1');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
    expect(Object.keys(parsed).length).toBeLessThanOrEqual(500);
    // 最新エントリが残っていること
    expect(getRecordedViewCount(1_700_000_000_000 + 509, 510)).toBe(509);
  });

  it('localStorage が利用不可・例外送出する環境でもクラッシュせず 0 を返す', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: (): Storage => {
        throw new Error('storage disabled');
      },
    });

    expect(() => getRecordedViewCount(1_700_000_000_000, 123)).not.toThrow();
    expect(getRecordedViewCount(1_700_000_000_000, 123)).toBe(0);
    expect(() => recordFilmViewCount(1_700_000_000_000, 123, 5)).not.toThrow();
    expect(getRecordedTouchMarks(1_700_000_000_000, 123)).toEqual([]);
    expect(() => recordFilmTouchMark(1_700_000_000_000, 123, 0.5, 0.5, 2)).not.toThrow();
  });

  it('触れた跡を記録・復元でき、座標クランプ・120件上限・一括保存・既存閲覧回数との互換性を満たす', () => {
    const createdAt = 1_700_000_000_000;
    const seed = 0xabcdef01;

    // 既存の閲覧回数データが先に記録されていても壊さない
    recordFilmViewCount(createdAt, seed, 3);
    expect(getRecordedTouchMarks(createdAt, seed)).toEqual([]);

    // 範囲外座標のクランプ
    const first = recordFilmTouchMark(createdAt, seed, -0.5, 1.8, 4);
    expect(first).toEqual([{ x: 0, y: 1, atView: 4 }]);
    expect(getRecordedViewCount(createdAt, seed)).toBe(3);

    // 非有限座標は追記されず既存配列を返す
    const ignored = recordFilmTouchMark(createdAt, seed, Number.NaN, 0.5, 5);
    expect(ignored).toEqual([{ x: 0, y: 1, atView: 4 }]);

    // 複数点の一括保存（不正要素はスキップ）
    const batch = recordFilmTouchMarks(createdAt, seed, [
      { x: 0.2, y: 0.3, atView: 5 },
      { x: Number.NaN, y: 0.4, atView: 5 },
      { x: 0.8, y: 0.9, atView: 6 },
    ]);
    expect(batch).toHaveLength(3);

    // 120件の上限に達すると古い跡が保持され、それ以上の追加は凍結される
    const manyMarks = Array.from({ length: 130 }, (_, idx) => ({
      x: idx / 130,
      y: 0.5,
      atView: 10 + idx,
    }));
    const frozen = recordFilmTouchMarks(createdAt, seed, manyMarks);
    expect(frozen).toHaveLength(120);
    // 最初の要素 (atView: 4) と一括追加分の先頭〜枠内要素が維持されていること
    expect(frozen[0]).toEqual({ x: 0, y: 1, atView: 4 });
    expect(frozen[3].atView).toBe(10);
    expect(frozen[119].atView).toBe(126);

    // 上限到達後の追加呼び出しは拒否（凍結）され既存配列が変わらないこと
    const afterFreeze = recordFilmTouchMark(createdAt, seed, 0.99, 0.99, 999);
    expect(afterFreeze).toEqual(frozen);
    expect(getRecordedTouchMarks(createdAt, seed)).toEqual(frozen);
  });

  it('localStorage の touches に不正な要素が混ざっていても安全にサニタイズして読み込む', () => {
    const createdAt = 1_700_000_000_000;
    const seed = 777;
    const key = buildFilmFingerprint(createdAt, seed);

    globalThis.localStorage.setItem(
      'film-lab:view-ledger:v1',
      JSON.stringify({
        [key]: {
          count: 5,
          updatedAt: 1000,
          touches: [
            { x: 0.25, y: 0.75, atView: 2 },
            { x: 'invalid', y: 0.5, atView: 3 },
            null,
            { x: 2.0, y: -1.0, atView: 4 },
          ],
        },
      })
    );

    expect(getRecordedViewCount(createdAt, seed)).toBe(5);
    expect(getRecordedTouchMarks(createdAt, seed)).toEqual([
      { x: 0.25, y: 0.75, atView: 2 },
      { x: 1, y: 0, atView: 4 },
    ]);
  });
});
