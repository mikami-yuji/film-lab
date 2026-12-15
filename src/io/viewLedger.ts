/**
 * ブラウザの localStorage を利用したフィルム固有閲覧回数台帳。
 * OS の制約（ダブルクリック起動直後の権限拒否や、D&D・フォールバック環境）で
 * 元ファイルへの上書きができない場合でも、同じフィルムを開き直した回数を確実に引き継ぐ。
 */

import { MAX_UINT32 } from '../core/filmFormat';

const LEDGER_STORAGE_KEY = 'film-lab:view-ledger:v1';
const MAX_LEDGER_ENTRIES = 500;

/** 台帳内の個別フィルム記録 */
interface LedgerEntry {
  count: number;
  updatedAt: number;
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
        sanitized[key] = {
          count: Math.min(MAX_UINT32, Math.floor(entry.count)),
          updatedAt:
            typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
              ? entry.updatedAt
              : 0,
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
  const existing = map[key]?.count ?? 0;
  const resolved = Math.min(MAX_UINT32, Math.max(existing, safeCount));

  map[key] = {
    count: resolved,
    updatedAt: Date.now(),
  };
  saveLedgerMap(map);

  return resolved;
}
