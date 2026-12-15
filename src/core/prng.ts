/**
 * 決定性疑似乱数生成器（PRNG）モジュール。
 * フィルム粒子ノイズや光漏れ等の経年劣化エフェクトをシード値に基づき再現性をもって生成する。
 */

/** 32bit 線形合同法（LCG）の乗数（Numerical Recipes 定数） */
const LCG_MULTIPLIER = 1664525;

/** 32bit 線形合同法（LCG）の増分（Numerical Recipes 定数） */
const LCG_INCREMENT = 1013904223;

/** 32bit 符号なし整数の最大値 + 1（[0, 1) 正規化用の除数） */
const UINT32_MODULUS = 0x100000000;

/**
 * 32bit 線形合同法（LCG）を用いて次の符号なし 32bit 整数状態を計算する。
 * JavaScript の倍精度浮動小数点数における乗算精度落ちを防ぐため Math.imul を使用する。
 *
 * @param state 現在の 32bit 状態値
 * @returns 次の 32bit 符号なし整数状態値（0 〜 4294967295）
 */
export function nextUint32(state: number): number {
  return (Math.imul(state, LCG_MULTIPLIER) + LCG_INCREMENT) >>> 0;
}

/**
 * 指定したシード値から [0, 1) の範囲で決定的な乱数を生成する関数を作成する。
 *
 * @param seed 初期シード値（内部で 32bit 符号なし整数に正規化される）
 * @returns 呼び出すたびに [0, 1) の数値を返す乱数生成関数
 */
export function createPrng(seed: number): () => number {
  let state: number = seed >>> 0;

  return (): number => {
    state = nextUint32(state);
    return state / UINT32_MODULUS;
  };
}

/**
 * 暗号学的に安全な乱数源を用いて 32bit 符号なし整数のランダムシードを生成する。
 * crypto.getRandomValues が利用できない環境では Math.random と現在時刻によるフォールバックを使用する。
 *
 * @returns 32bit 符号なし整数（0 〜 4294967295）
 */
export function generateRandomSeed(): number {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      typeof globalThis.crypto !== 'undefined' &&
      typeof globalThis.crypto.getRandomValues === 'function'
    ) {
      const buffer = new Uint32Array(1);
      globalThis.crypto.getRandomValues(buffer);
      return buffer[0] >>> 0;
    }
  } catch {
    // Web Crypto API 呼び出しに失敗した場合はフォールバック処理へ移行する
  }

  const randomPart = Math.floor(Math.random() * UINT32_MODULUS) >>> 0;
  const timePart = Date.now() >>> 0;
  return (randomPart ^ timePart) >>> 0;
}
