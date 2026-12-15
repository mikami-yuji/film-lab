/**
 * フィルムの経年劣化度・経過日数を計算するモジュール。
 */

import type { DecayMetrics } from '../types/film';

/** 1日あたりのミリ秒数（24 * 60 * 60 * 1000） */
const MS_PER_DAY = 86_400_000;

/** 閲覧1回あたりの劣化係数 */
const VIEW_COUNT_DECAY_WEIGHT = 0.06;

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
  const decay = Math.min(
    1.0,
    safeViewCount * VIEW_COUNT_DECAY_WEIGHT + elapsedDays * ELAPSED_DAY_DECAY_WEIGHT,
  );
  const decayPercent = Math.round(decay * 100);

  return {
    elapsedDays,
    decay,
    decayPercent,
  };
}
