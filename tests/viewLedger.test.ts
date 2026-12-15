/**
 * localStorage フィルム閲覧台帳のユニットテスト。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildFilmFingerprint,
  getRecordedViewCount,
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
  });
});
