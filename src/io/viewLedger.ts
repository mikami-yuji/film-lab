/**
 * ブラウザの localStorage を利用したフィルム固有閲覧回数・触れた跡の台帳。
 * OS の制約（ダブルクリック起動直後の権限拒否や、D&D・フォールバック環境）で
 * 元ファイルへの上書きができない場合でも、閲覧回数とクリックして触れた位置を確実に引き継ぐ。
 */

import { MAX_UINT32 } from '../core/filmFormat';

const LEDGER_STORAGE_KEY = 'film-lab:view-ledger:v1';
const MAX_LEDGER_ENTRIES = 500;
/** 1枚のフィルムに記録できる触れた跡の上限（上限到達時は追加を凍結する） */
export const MAX_TOUCH_MARKS_PER_FILM = 120;

/** 写真に触れた（クリックした）位置と回数の記録 */
export interface TouchMark {
  /** 正規化 X 座標（0.0〜1.0） */
  x: number;
  /** 正規化 Y 座標（0.0〜1.0） */
  y: number;
  /** 触れた時点の閲覧回数（0 以上の整数） */
  atView: number;
}

/** 台帳内の個別フィルム記録 */
interface LedgerEntry {
  count: number;
  updatedAt: number;
  touches?: TouchMark[];
}

/** 台帳全体のマップ */
type LedgerMap = Record<string, LedgerEntry>;

/**
 * 作成日時とシード値からフィルム固有の識別キー（指紋）を生成する。
 *
 * @param createdAt 作成日時 UNIX タイムスタンプ（ms）
 * @param seed 32bit ランダムシード
 * @returns 識別キー文字列
 */
export function buildFilmFingerprint(createdAt: number, seed: number): string {
  const safeCreatedAt = Number.isFinite(createdAt) ? Math.max(0, Math.floor(createdAt)) : 0;
  const safeSeed = Number.isFinite(seed) ? seed >>> 0 : 0;
  return `${safeCreatedAt}:${safeSeed}`;
}

/**
 * 未知入力から TouchMark 配列を安全にバリデーション・サニタイズする。
 */
function sanitizeTouchMarks(rawTouches: unknown): TouchMark[] {
  if (!Array.isArray(rawTouches)) {
    return [];
  }

  const sanitized: TouchMark[] = [];
  for (const item of rawTouches) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const candidate = item as Partial<TouchMark>;
    if (
      typeof candidate.x !== 'number' ||
      !Number.isFinite(candidate.x) ||
      typeof candidate.y !== 'number' ||
      !Number.isFinite(candidate.y) ||
      typeof candidate.atView !== 'number' ||
      !Number.isFinite(candidate.atView)
    ) {
      continue;
    }

    sanitized.push({
      x: Math.min(1, Math.max(0, candidate.x)),
      y: Math.min(1, Math.max(0, candidate.y)),
      atView: Math.min(MAX_UINT32, Math.max(0, Math.floor(candidate.atView))),
    });
  }

  if (sanitized.length > MAX_TOUCH_MARKS_PER_FILM) {
    return sanitized.slice(0, MAX_TOUCH_MARKS_PER_FILM);
  }
  return sanitized;
}

/**
 * localStorage から台帳マップを安全に読み込む。
 * 環境非対応や JSON 破損時は空オブジェクトを返す。
 */
function loadLedgerMap(): LedgerMap {
  try {
    if (typeof globalThis.localStorage === 'undefined') {
      return {};
    }
    const raw = globalThis.localStorage.getItem(LEDGER_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }

    const sanitized: LedgerMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') {
        continue;
      }
      const entry = value as Partial<LedgerEntry>;
      if (
        typeof entry.count === 'number' &&
        Number.isFinite(entry.count) &&
        entry.count >= 0
      ) {
        const safeTouches = sanitizeTouchMarks(entry.touches);
        sanitized[key] = {
          count: Math.min(MAX_UINT32, Math.floor(entry.count)),
          updatedAt:
            typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
              ? entry.updatedAt
              : 0,
          ...(safeTouches.length > 0 ? { touches: safeTouches } : {}),
        };
      }
    }
    return sanitized;
  } catch {
    return {};
  }
}

/**
 * 台帳マップを最大エントリ数以内にトリムして localStorage へ保存する。
 */
function saveLedgerMap(map: LedgerMap): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') {
      return;
    }

    const entries = Object.entries(map);
    if (entries.length > MAX_LEDGER_ENTRIES) {
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const trimmed = entries.slice(entries.length - MAX_LEDGER_ENTRIES);
      const nextMap: LedgerMap = {};
      for (const [k, v] of trimmed) {
        nextMap[k] = v;
      }
      globalThis.localStorage.setItem(LEDGER_STORAGE_KEY, JSON.stringify(nextMap));
      return;
    }

    globalThis.localStorage.setItem(LEDGER_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ストレージ容量超過やプライベートブラウズ制限時は例外を握りつぶす
  }
}

/**
 * 指定フィルムの記録済み閲覧回数を取得する。
 * 未記録・非対応環境・データ破損時は 0 を返し、例外を送出しない。
 *
 * @param createdAt 作成日時（ms）
 * @param seed シード値
 * @returns 記録済みの閲覧回数（0 以上）
 */
export function getRecordedViewCount(createdAt: number, seed: number): number {
  const key = buildFilmFingerprint(createdAt, seed);
  const map = loadLedgerMap();
  return map[key]?.count ?? 0;
}

/**
 * 指定フィルムの閲覧回数を台帳へ記録する。
 * 既存記録より小さい値が渡された場合は減算せず、大きい方の値を保持する。
 * 既存の触れた跡配列もそのまま引き継いで保存する。
 *
 * @param createdAt 作成日時（ms）
 * @param seed シード値
 * @param viewCount 新しい閲覧回数
 * @returns 確定した閲覧回数
 */
export function recordFilmViewCount(
  createdAt: number,
  seed: number,
  viewCount: number
): number {
  const safeCount = Number.isFinite(viewCount)
    ? Math.min(MAX_UINT32, Math.max(0, Math.floor(viewCount)))
    : 0;
  const key = buildFilmFingerprint(createdAt, seed);
  const map = loadLedgerMap();
  const existingEntry = map[key];
  const existing = existingEntry?.count ?? 0;
  const resolved = Math.min(MAX_UINT32, Math.max(existing, safeCount));

  map[key] = {
    count: resolved,
    updatedAt: Date.now(),
    ...(existingEntry?.touches && existingEntry.touches.length > 0
      ? { touches: existingEntry.touches }
      : {}),
  };
  saveLedgerMap(map);

  return resolved;
}

/**
 * 指定フィルムに記録されている「触れた跡」一覧のコピーを取得する。
 * 未記録・非対応環境・データ破損時は空配列を返す。
 *
 * @param createdAt 作成日時（ms）
 * @param seed シード値
 * @returns TouchMark の配列コピー
 */
export function getRecordedTouchMarks(createdAt: number, seed: number): TouchMark[] {
  const key = buildFilmFingerprint(createdAt, seed);
  const map = loadLedgerMap();
  const touches = map[key]?.touches;
  if (!touches || touches.length === 0) {
    return [];
  }
  return touches.map((mark) => ({ ...mark }));
}

/**
 * 指定フィルムに複数の「触れた跡」を一括追加記録する（1枚あたり最大 120 個）。
 * すでに上限に達している場合は古い跡を消さず、そのまま凍結して返す。
 * 非有限座標を含む不正要素はスキップし、すべての例外を安全に捕捉する。
 *
 * @param createdAt 作成日時（ms）
 * @param seed シード値
 * @param newMarks 追加する TouchMark 配列
 * @returns 更新後の TouchMark 配列コピー
 */
export function recordFilmTouchMarks(
  createdAt: number,
  seed: number,
  newMarks: ReadonlyArray<TouchMark>
): TouchMark[] {
  const key = buildFilmFingerprint(createdAt, seed);
  const map = loadLedgerMap();
  const existingEntry = map[key];
  const currentTouches = existingEntry?.touches ? existingEntry.touches.map((m) => ({ ...m })) : [];

  const remainingSlots = MAX_TOUCH_MARKS_PER_FILM - currentTouches.length;
  if (remainingSlots <= 0 || !Array.isArray(newMarks) || newMarks.length === 0) {
    return currentTouches;
  }

  const validIncoming: TouchMark[] = [];
  for (const mark of newMarks) {
    if (validIncoming.length >= remainingSlots) {
      break;
    }
    if (!mark || !Number.isFinite(mark.x) || !Number.isFinite(mark.y)) {
      continue;
    }
    const safeAtView = Number.isFinite(mark.atView)
      ? Math.min(MAX_UINT32, Math.max(0, Math.floor(mark.atView)))
      : 0;
    validIncoming.push({
      x: Math.min(1, Math.max(0, mark.x)),
      y: Math.min(1, Math.max(0, mark.y)),
      atView: safeAtView,
    });
  }

  if (validIncoming.length === 0) {
    return currentTouches;
  }

  const nextTouches = [...currentTouches, ...validIncoming];
  const lastAtView = validIncoming[validIncoming.length - 1].atView;
  map[key] = {
    count: existingEntry?.count ?? lastAtView,
    updatedAt: Date.now(),
    touches: nextTouches,
  };
  saveLedgerMap(map);

  return nextTouches.map((mark) => ({ ...mark }));
}

/**
 * 指定フィルムに新しい「触れた跡」を追加記録する（1枚あたり最大 120 個、上限到達時は凍結）。
 * 非有限座標が渡された場合は既存の跡を変更せずそのまま返す。
 *
 * @param createdAt 作成日時（ms）
 * @param seed シード値
 * @param x 正規化 X 座標（0.0〜1.0 にクランプ）
 * @param y 正規化 Y 座標（0.0〜1.0 にクランプ）
 * @param atView 触れた時点の閲覧回数
 * @returns 更新後の TouchMark 配列コピー
 */
export function recordFilmTouchMark(
  createdAt: number,
  seed: number,
  x: number,
  y: number,
  atView: number
): TouchMark[] {
  return recordFilmTouchMarks(createdAt, seed, [{ x, y, atView }]);
}
