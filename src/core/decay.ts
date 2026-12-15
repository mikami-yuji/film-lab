/**
 * フィルムの経年劣化度・経過日数を計算するモジュール。
 */

import type { DecayMetrics } from '../types/film';

/** 1日あたりのミリ秒数（24 * 60 * 60 * 1000） */
const MS_PER_DAY = 86_400_000;

/** 無劣化で閲覧できる初回回数（1回目は完全無劣化） */
export const FREE_VIEW_COUNT = 1;

/** 完全劣化（decay = 1.0）に達する閲覧回数上限 */
export const MAX_VIEW_COUNT = 10;

/** 2回目以降の閲覧1回あたりの劣化係数（10回目でちょうど 1.0 に到達） */
export const VIEW_COUNT_DECAY_WEIGHT = 1 / (MAX_VIEW_COUNT - FREE_VIEW_COUNT);

/** 経過1日あたりの劣化係数 */
const ELAPSED_DAY_DECAY_WEIGHT = 0.015;

/**
 * 作成日時から現在時刻までの経過日数を計算する。
 * 端末時計のズレ等で現在時刻が作成日時より過去になっている場合や、
 * 非有限値（NaN / Infinity 等）が渡された場合は安全に 0 以上へクランプする。
 *
 * @param createdAtMs 作成日時の UNIX タイムスタンプ（ミリ秒）
 * @param nowMs 基準となる現在時刻の UNIX タイムスタンプ（ミリ秒、省略時は Date.now()）
 * @returns 経過日数（0 以上の有限値）
 */
export function calculateElapsedDays(
  createdAtMs: number,
  nowMs: number = Date.now(),
): number {
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(nowMs)) {
    return 0;
  }

  return Math.max(0, (nowMs - createdAtMs) / MS_PER_DAY);
}

/**
 * 閲覧回数と経過日数からフィルムの経年劣化メトリクスを算出する。
 * 劣化度（decay）は 0.0 〜 1.0 の範囲にクランプされる。
 *
 * @param viewCount 閲覧回数
 * @param createdAtMs 作成日時の UNIX タイムスタンプ（ミリ秒）
 * @param nowMs 基準となる現在時刻の UNIX タイムスタンプ（ミリ秒、省略時は Date.now()）
 * @returns 経過日数・劣化度（0..1）・劣化パーセント（0..100）を含むメトリクス
 */
export function calculateDecay(
  viewCount: number,
  createdAtMs: number,
  nowMs: number = Date.now(),
): DecayMetrics {
  const safeViewCount = Number.isFinite(viewCount) ? Math.max(0, viewCount) : 0;
  const elapsedDays = calculateElapsedDays(createdAtMs, nowMs);

  // 1回目までの閲覧は経過日数にかかわらず完全に劣化なし
  if (safeViewCount <= FREE_VIEW_COUNT) {
    return {
      elapsedDays,
      decay: 0,
      decayPercent: 0,
    };
  }

  const effectiveViews = safeViewCount - FREE_VIEW_COUNT;
  const decay = Math.min(
    1.0,
    effectiveViews * VIEW_COUNT_DECAY_WEIGHT + elapsedDays * ELAPSED_DAY_DECAY_WEIGHT,
  );
  const decayPercent = Math.round(decay * 100);

  return {
    elapsedDays,
    decay,
    decayPercent,
  };
}

/**
 * 現在の劣化度から、寿命到達（decay = 1.0）までの残り閲覧回数の目安を算出する。
 * 非有限値は 0 として扱い、寿命到達済み（decay >= 1.0）の場合は 0 を返す。
 *
 * @param decay 現在の劣化度（0.0〜1.0）
 * @returns 寿命到達までの残り閲覧回数の目安（0 以上の整数）
 */
export function estimateRemainingViews(decay: number): number {
  const safeDecay = Number.isFinite(decay) ? Math.min(1, Math.max(0, decay)) : 0;
  if (safeDecay >= 1) {
    return 0;
  }

  // IEEE-754 浮動小数点誤差（例: (1 - 0.94) / 0.06 = 1.0000000000000009）で 1 回多く算出されるのを防ぐ
  return Math.max(1, Math.ceil((1 - safeDecay) / VIEW_COUNT_DECAY_WEIGHT - 1e-9));
}
