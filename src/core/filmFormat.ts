/**
 * `.film` 独自バイナリフォーマットのエンコード・デコードおよび閲覧回数更新モジュール。
 *
 * バイナリ構造（先頭 32 バイト固定ヘッダー、すべてビッグエンディアン）:
 * - 0..7   (8B ASCII)   : マジックナンバー "FILM0001"
 * - 8..15  (8B BigUint64): 作成日時 UNIX タイムスタンプ（ミリ秒）
 * - 16..19 (4B Uint32)  : 閲覧回数（初期値 0）
 * - 20..23 (4B Uint32)  : ランダムシード
 * - 24     (1B Uint8)   : 内部 MIME コード（1: image/jpeg, 2: image/png, 3: image/webp）
 * - 25..31 (7B 予約)    : 0 埋め
 * - 32..末尾 (可変)     : 画像本体バイナリ（Uint8Array）
 */

import type {
  EncodeFilmOptions,
  FilmFormatErrorCode,
  FilmHeader,
  FilmMimeCode,
  FilmMimeType,
  ParsedFilm,
} from '../types/film';
import { generateRandomSeed } from './prng';

/** `.film` ファイル先頭に付与するマジックナンバー */
export const FILM_MAGIC = 'FILM0001';

/** `.film` 固定ヘッダーのバイト長 */
export const FILM_HEADER_SIZE = 32;

/** 32bit 符号なし整数の上限値（閲覧回数オーバーフロー防止用） */
export const MAX_UINT32 = 0xffffffff;

/** ヘッダー内の各フィールドオフセット定義 */
const OFFSET_MAGIC = 0;
const OFFSET_CREATED_AT = 8;
const OFFSET_VIEW_COUNT = 16;
const OFFSET_SEED = 20;
const OFFSET_MIME_CODE = 24;
const OFFSET_RESERVED = 25;
const RESERVED_SIZE = 7;

/**
 * `.film` バイナリのパース・生成時に発生する構造化エラー。
 */
export class FilmFormatError extends Error {
  /** エラー種別を識別するためのコード */
  public readonly code: FilmFormatErrorCode;

  /**
   * FilmFormatError を生成する。
   *
   * @param code エラーコード
   * @param message 人間が判読可能なエラーメッセージ
   */
  public constructor(code: FilmFormatErrorCode, message: string) {
    super(message);
    this.name = 'FilmFormatError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * 内部 MIME コード（1〜3）を対応する MIME タイプ文字列へ変換する。
 *
 * @param code 内部 MIME コード
 * @returns MIME タイプ文字列
 * @throws {FilmFormatError} 未知の MIME コードが指定された場合（UNSUPPORTED_MIME）
 */
export function mimeCodeToType(code: number): FilmMimeType {
  switch (code) {
    case 1:
      return 'image/jpeg';
    case 2:
      return 'image/png';
    case 3:
      return 'image/webp';
    default:
      throw new FilmFormatError(
        'UNSUPPORTED_MIME',
        `サポートされていない MIME コードです: ${String(code)}`,
      );
  }
}

/**
 * MIME タイプ文字列を内部 MIME コード（1〜3）へ変換する。
 *
 * @param mimeType 画像の MIME タイプ文字列
 * @returns 内部 MIME コード（1 | 2 | 3）
 * @throws {FilmFormatError} 非対応の MIME タイプが指定された場合（UNSUPPORTED_MIME）
 */
export function mimeTypeToCode(mimeType: string): FilmMimeCode {
  const normalized = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  switch (normalized) {
    case 'image/jpeg':
      return 1;
    case 'image/png':
      return 2;
    case 'image/webp':
      return 3;
    default:
      throw new FilmFormatError(
        'UNSUPPORTED_MIME',
        `サポートされていない画像形式です: ${String(mimeType)}`,
      );
  }
}

/**
 * 作成日時タイムスタンプの妥当性を検証し、安全な整数値へ正規化する。
 *
 * @param createdAt 作成日時（ミリ秒）
 * @returns 検証・切り捨て済みの整数タイムスタンプ
 * @throws {FilmFormatError} 非有限値、負値、または安全な整数範囲を超える場合（INVALID_TIMESTAMP）
 */
function validateCreatedAt(createdAt: number): number {
  if (
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    createdAt < 0 ||
    createdAt > Number.MAX_SAFE_INTEGER
  ) {
    throw new FilmFormatError(
      'INVALID_TIMESTAMP',
      `作成日時タイムスタンプが不正です: ${String(createdAt)}`,
    );
  }

  return Math.floor(createdAt);
}

/**
 * 先頭 8 バイトから ASCII マジックナンバーを読み取る。
 *
 * @param bytes `.film` バイナリ配列
 * @returns 8 文字の ASCII 文字列
 */
function readMagic(bytes: Uint8Array): string {
  let magic = '';
  for (let i = 0; i < FILM_MAGIC.length; i += 1) {
    magic += String.fromCharCode(bytes[OFFSET_MAGIC + i]);
  }
  return magic;
}

/**
 * 画像本体とメタデータから `.film` バイナリを生成（エンコード）する。
 *
 * @param options エンコードオプション
 * @returns 生成された `.film` バイナリ（Uint8Array）
 * @throws {FilmFormatError} 画像データが空、MIME不正、またはタイムスタンプ不正の場合
 */
export function encodeFilm(options: EncodeFilmOptions): Uint8Array {
  if (!options || !(options.imageData instanceof Uint8Array)) {
    throw new FilmFormatError(
      'ENCODE_ERROR',
      'エンコード対象の画像データが Uint8Array ではありません。',
    );
  }

  if (options.imageData.byteLength === 0) {
    throw new FilmFormatError(
      'EMPTY_IMAGE_BODY',
      '画像本体データが空のため .film ファイルを生成できません。',
    );
  }

  // MIME コードの妥当性を検証
  mimeCodeToType(options.mimeCode);

  const rawCreatedAt = options.createdAt ?? Date.now();
  const safeCreatedAt = validateCreatedAt(rawCreatedAt);

  const rawViewCount = options.viewCount ?? 0;
  if (typeof rawViewCount !== 'number' || !Number.isFinite(rawViewCount)) {
    throw new FilmFormatError(
      'ENCODE_ERROR',
      `閲覧回数が不正な数値です: ${String(rawViewCount)}`,
    );
  }
  const safeViewCount = Math.min(MAX_UINT32, Math.max(0, Math.floor(rawViewCount)));

  const rawSeed = options.seed ?? generateRandomSeed();
  if (typeof rawSeed !== 'number' || !Number.isFinite(rawSeed)) {
    throw new FilmFormatError(
      'ENCODE_ERROR',
      `シード値が不正な数値です: ${String(rawSeed)}`,
    );
  }
  const safeSeed = rawSeed >>> 0;

  try {
    const totalLength = FILM_HEADER_SIZE + options.imageData.byteLength;
    const output = new Uint8Array(totalLength);
    const view = new DataView(output.buffer, output.byteOffset, output.byteLength);

    // 0..7: マジックナンバー "FILM0001" を ASCII で書き込み
    for (let i = 0; i < FILM_MAGIC.length; i += 1) {
      output[OFFSET_MAGIC + i] = FILM_MAGIC.charCodeAt(i);
    }

    // 8..15: 作成日時 UNIX タイムスタンプ ms（ビッグエンディアン BigUint64）
    view.setBigUint64(OFFSET_CREATED_AT, BigInt(Math.floor(safeCreatedAt)), false);

    // 16..19: 閲覧回数（ビッグエンディアン Uint32）
    view.setUint32(OFFSET_VIEW_COUNT, safeViewCount, false);

    // 20..23: ランダムシード（ビッグエンディアン Uint32）
    view.setUint32(OFFSET_SEED, safeSeed, false);

    // 24: 内部 MIME コード（Uint8）
    view.setUint8(OFFSET_MIME_CODE, options.mimeCode);

    // 25..31: 予約領域 7 バイトを明示的に 0 埋め
    output.fill(0, OFFSET_RESERVED, OFFSET_RESERVED + RESERVED_SIZE);

    // 32..末尾: 画像本体バイナリをバイト単位でコピー
    output.set(options.imageData, FILM_HEADER_SIZE);

    return output;
  } catch (error: unknown) {
    if (error instanceof FilmFormatError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new FilmFormatError(
      'ENCODE_ERROR',
      `.film バイナリの生成中にエラーが発生しました: ${detail}`,
    );
  }
}

/**
 * `.film` バイナリを解析（デコード）し、ヘッダー情報と画像本体を取り出す。
 *
 * @param bytes 読み込んだ `.film` バイナリ
 * @returns 解析済みのヘッダーと画像本体データ
 * @throws {FilmFormatError} サイズ不足、空ボディ、不正マジック、未知MIME、不正タイムスタンプの場合
 */
export function decodeFilm(bytes: Uint8Array): ParsedFilm {
  if (!(bytes instanceof Uint8Array)) {
    throw new FilmFormatError(
      'TOO_SHORT',
      '入力データが有効な Uint8Array ではありません。',
    );
  }

  if (bytes.byteLength < FILM_HEADER_SIZE) {
    throw new FilmFormatError(
      'TOO_SHORT',
      `ファイルサイズが不足しています（${bytes.byteLength} バイト / 最低 ${FILM_HEADER_SIZE} バイト以上が必要）。`,
    );
  }

  if (bytes.byteLength === FILM_HEADER_SIZE) {
    throw new FilmFormatError(
      'EMPTY_IMAGE_BODY',
      '画像本体データが空です（ヘッダー 32 バイトのみ）。',
    );
  }

  const magic = readMagic(bytes);
  if (magic !== FILM_MAGIC) {
    throw new FilmFormatError(
      'INVALID_MAGIC',
      `不正なマジックナンバーです: "${magic}"（期待値: "${FILM_MAGIC}"）`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 作成日時（BigUint64）の安全範囲検証
  const createdAtBigInt = view.getBigUint64(OFFSET_CREATED_AT, false);
  if (createdAtBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FilmFormatError(
      'INVALID_TIMESTAMP',
      `作成日時タイムスタンプが安全な整数範囲を超えています: ${createdAtBigInt.toString()}`,
    );
  }
  const createdAt = validateCreatedAt(Number(createdAtBigInt));

  const viewCount = view.getUint32(OFFSET_VIEW_COUNT, false);
  const seed = view.getUint32(OFFSET_SEED, false);
  const rawMimeCode = view.getUint8(OFFSET_MIME_CODE);
  const mimeType = mimeCodeToType(rawMimeCode);
  const mimeCode = rawMimeCode as FilmMimeCode;

  // 元の配列変更による影響を避けるため、画像本体を独立した Uint8Array として切り出す
  const imageData = bytes.slice(FILM_HEADER_SIZE);

  return {
    header: {
      magic,
      createdAt,
      viewCount,
      seed,
      mimeCode,
      mimeType,
    },
    imageData,
  };
}

/**
 * `.film` バイナリの妥当性を検証した上で、閲覧回数フィールド（16..19）を指定値へ更新した新しいバイナリを返す。
 * 画像本体（32..末尾）や他のヘッダー項目は再圧縮せずバイト単位でそのままコピーする。
 *
 * @param bytes 元の `.film` バイナリ
 * @param nextViewCount 設定する閲覧回数（0 以上の有限値、上限 MAX_UINT32 にクランプ）
 * @returns 更新後のバイナリと更新後ヘッダー
 * @throws {FilmFormatError} バイナリ不正または nextViewCount が不正な数値の場合
 */
export function setFilmViewCount(
  bytes: Uint8Array,
  nextViewCount: number,
): { bytes: Uint8Array; header: FilmHeader } {
  const parsed = decodeFilm(bytes);

  if (typeof nextViewCount !== 'number' || !Number.isFinite(nextViewCount) || nextViewCount < 0) {
    throw new FilmFormatError(
      'ENCODE_ERROR',
      `閲覧回数の設定値が不正です: ${String(nextViewCount)}`,
    );
  }

  const safeViewCount = Math.min(MAX_UINT32, Math.max(0, Math.floor(nextViewCount)));

  const updatedBytes = new Uint8Array(bytes.byteLength);
  updatedBytes.set(bytes);

  const view = new DataView(
    updatedBytes.buffer,
    updatedBytes.byteOffset,
    updatedBytes.byteLength,
  );
  view.setUint32(OFFSET_VIEW_COUNT, safeViewCount, false);

  return {
    bytes: updatedBytes,
    header: {
      ...parsed.header,
      viewCount: safeViewCount,
    },
  };
}

/**
 * `.film` バイナリの妥当性を検証した上で閲覧回数を加算した新しいバイナリを返す。
 * 先頭 32 バイトの閲覧回数フィールド（16..19）のみを書き換え、
 * 画像本体（32..末尾）は再圧縮せずバイト単位でそのままコピーする。
 *
 * @param bytes 元の `.film` バイナリ
 * @param delta 加算する閲覧回数（デフォルト 1）
 * @returns 更新後のバイナリと更新後ヘッダー
 * @throws {FilmFormatError} バイナリ不正または delta が不正な数値の場合
 */
export function incrementFilmViewCount(
  bytes: Uint8Array,
  delta: number = 1,
): { bytes: Uint8Array; header: FilmHeader } {
  const parsed = decodeFilm(bytes);

  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta < 0) {
    throw new FilmFormatError(
      'ENCODE_ERROR',
      `閲覧回数の加算値が不正です: ${String(delta)}`,
    );
  }

  const safeDelta = Math.floor(delta);
  const nextViewCount = Math.min(MAX_UINT32, parsed.header.viewCount + safeDelta);

  return setFilmViewCount(bytes, nextViewCount);
}

/**
 * `.film` バイナリの妥当性を検証した上で、ヘッダーのシード値（20..23）のみを更新した新しいバイナリを返す。
 * 画像本体（32..末尾）や他のヘッダー項目は再圧縮せずバイト単位でそのまま保持する。
 *
 * @param bytes 元の `.film` バイナリ
 * @param nextSeed 新しいシード値（省略時は現在と異なるランダムシードを自動生成）
 * @returns シード更新後のバイナリと更新後ヘッダー
 * @throws {FilmFormatError} バイナリ不正または nextSeed が不正な数値の場合
 */
export function updateFilmSeed(
  bytes: Uint8Array,
  nextSeed?: number,
): { bytes: Uint8Array; header: FilmHeader } {
  const parsed = decodeFilm(bytes);

  let resolvedSeed: number;
  if (nextSeed !== undefined) {
    if (typeof nextSeed !== 'number' || !Number.isFinite(nextSeed)) {
      throw new FilmFormatError(
        'ENCODE_ERROR',
        `シード値が不正な数値です: ${String(nextSeed)}`,
      );
    }
    resolvedSeed = nextSeed >>> 0;
  } else {
    const candidate = generateRandomSeed() >>> 0;
    resolvedSeed =
      candidate === parsed.header.seed ? (candidate ^ 0x9e3779b9) >>> 0 : candidate;
  }

  const updatedBytes = new Uint8Array(bytes.byteLength);
  updatedBytes.set(bytes);

  const view = new DataView(
    updatedBytes.buffer,
    updatedBytes.byteOffset,
    updatedBytes.byteLength,
  );
  view.setUint32(OFFSET_SEED, resolvedSeed, false);

  return {
    bytes: updatedBytes,
    header: {
      ...parsed.header,
      seed: resolvedSeed,
    },
  };
}
