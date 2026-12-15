/**
 * `.film` 独自バイナリフォーマット（エンコード/デコード/閲覧回数更新）のユニットテスト。
 */

import { describe, expect, it } from 'vitest';
import {
  decodeFilm,
  encodeFilm,
  FILM_HEADER_SIZE,
  FILM_MAGIC,
  FilmFormatError,
  incrementFilmViewCount,
  MAX_UINT32,
  mimeCodeToType,
  mimeTypeToCode,
  setFilmViewCount,
  updateFilmSeed,
} from '../src/core/filmFormat';
import type { FilmFormatErrorCode, FilmMimeCode } from '../src/types/film';

/** テスト用のダミー画像バイト列を生成する */
function createSampleBody(length: number = 16): Uint8Array {
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    data[i] = (i * 37 + 11) & 0xff;
  }
  return data;
}

/** FilmFormatError のエラーコードを検証するアサーションヘルパー */
function expectFilmError(fn: () => unknown, expectedCode: FilmFormatErrorCode): void {
  try {
    fn();
    expect.fail(`FilmFormatError(${expectedCode}) が送出されませんでした`);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(FilmFormatError);
    expect((error as FilmFormatError).code).toBe(expectedCode);
  }
}

describe('filmFormat', () => {
  it('MIME コードと MIME タイプの相互変換が正しく動作する', () => {
    expect(mimeCodeToType(1)).toBe('image/jpeg');
    expect(mimeCodeToType(2)).toBe('image/png');
    expect(mimeCodeToType(3)).toBe('image/webp');

    expect(mimeTypeToCode('image/jpeg')).toBe(1);
    expect(mimeTypeToCode('image/png')).toBe(2);
    expect(mimeTypeToCode('image/webp')).toBe(3);

    expectFilmError(() => mimeCodeToType(0), 'UNSUPPORTED_MIME');
    expectFilmError(() => mimeCodeToType(4), 'UNSUPPORTED_MIME');
    expectFilmError(() => mimeTypeToCode('image/gif'), 'UNSUPPORTED_MIME');
  });

  it('正常系: エンコードとデコードでヘッダー・画像本体が完全一致する', () => {
    const body = createSampleBody(64);
    const createdAt = 1_734_264_000_123;
    const viewCount = 12;
    const seed = 0x1a2b3c4d;
    const mimeCode: FilmMimeCode = 2;

    const encoded = encodeFilm({
      createdAt,
      viewCount,
      seed,
      mimeCode,
      imageData: body,
    });

    expect(encoded.byteLength).toBe(FILM_HEADER_SIZE + body.byteLength);

    const decoded = decodeFilm(encoded);
    expect(decoded.header).toEqual({
      magic: FILM_MAGIC,
      createdAt,
      viewCount,
      seed,
      mimeCode: 2,
      mimeType: 'image/png',
    });
    expect(decoded.imageData).toEqual(body);
  });

  it('ビッグエンディアン配置および予約 7 バイト（25..31）の 0 埋めを検証する', () => {
    const body = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const createdAt = 0x010203040506; // 1,108,152,157,446 ms
    const viewCount = 0x11223344;
    const seed = 0xaabbccdd;

    const encoded = encodeFilm({
      createdAt,
      viewCount,
      seed,
      mimeCode: 1,
      imageData: body,
    });

    // 0..7: ASCII "FILM0001"
    const magicBytes = Array.from(encoded.slice(0, 8)).map((b) => String.fromCharCode(b));
    expect(magicBytes.join('')).toBe('FILM0001');

    // 8..15: BigUint64 (ビッグエンディアン)
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getBigUint64(8, false)).toBe(BigInt(createdAt));
    expect(encoded[8]).toBe(0x00);
    expect(encoded[9]).toBe(0x00);
    expect(encoded[10]).toBe(0x01);
    expect(encoded[15]).toBe(0x06);

    // 16..19: Uint32 viewCount (ビッグエンディアン)
    expect(Array.from(encoded.slice(16, 20))).toEqual([0x11, 0x22, 0x33, 0x44]);

    // 20..23: Uint32 seed (ビッグエンディアン)
    expect(Array.from(encoded.slice(20, 24))).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);

    // 24: Uint8 mimeCode
    expect(encoded[24]).toBe(1);

    // 25..31: 予約領域 7 バイトがすべて 0
    expect(Array.from(encoded.slice(25, 32))).toEqual([0, 0, 0, 0, 0, 0, 0]);

    // 32..末尾: 画像本体
    expect(Array.from(encoded.slice(32))).toEqual([0xff, 0xd8, 0xff, 0xe0]);
  });

  it('byteOffset が 0 以外の Uint8Array サブ配列でも正しくデコードできる', () => {
    const encoded = encodeFilm({
      createdAt: 1_700_000_000_000,
      viewCount: 3,
      seed: 999,
      mimeCode: 3,
      imageData: createSampleBody(10),
    });

    const padded = new Uint8Array(encoded.byteLength + 16);
    padded.set(encoded, 7);
    const sliceView = padded.subarray(7, 7 + encoded.byteLength);

    const decoded = decodeFilm(sliceView);
    expect(decoded.header.mimeType).toBe('image/webp');
    expect(decoded.header.viewCount).toBe(3);
    expect(decoded.header.seed).toBe(999);
  });

  it('境界値・異常系: 0B / 10B / 32Bちょうど / 不正マジック / 未知MIME を適切に拒否する', () => {
    // 0B / 10B / 31B -> TOO_SHORT
    expectFilmError(() => decodeFilm(new Uint8Array(0)), 'TOO_SHORT');
    expectFilmError(() => decodeFilm(new Uint8Array(10)), 'TOO_SHORT');
    expectFilmError(() => decodeFilm(new Uint8Array(31)), 'TOO_SHORT');

    // 32B ちょうど -> EMPTY_IMAGE_BODY
    expectFilmError(() => decodeFilm(new Uint8Array(32)), 'EMPTY_IMAGE_BODY');
    const validHeaderOnly = encodeFilm({
      createdAt: 1_700_000_000_000,
      mimeCode: 1,
      imageData: new Uint8Array([1]),
    }).slice(0, 32);
    expectFilmError(() => decodeFilm(validHeaderOnly), 'EMPTY_IMAGE_BODY');

    // encodeFilm への空本体 -> EMPTY_IMAGE_BODY
    expectFilmError(
      () =>
        encodeFilm({
          mimeCode: 1,
          imageData: new Uint8Array(0),
        }),
      'EMPTY_IMAGE_BODY',
    );

    // 不正マジックナンバー -> INVALID_MAGIC
    const badMagic = encodeFilm({
      createdAt: 1_700_000_000_000,
      mimeCode: 1,
      imageData: createSampleBody(8),
    });
    badMagic[0] = 'X'.charCodeAt(0);
    expectFilmError(() => decodeFilm(badMagic), 'INVALID_MAGIC');

    // 未知 MIME コード -> UNSUPPORTED_MIME
    const badMime = encodeFilm({
      createdAt: 1_700_000_000_000,
      mimeCode: 1,
      imageData: createSampleBody(8),
    });
    badMime[24] = 99;
    expectFilmError(() => decodeFilm(badMime), 'UNSUPPORTED_MIME');
  });

  it('非有限・負値・安全範囲外のタイムスタンプで INVALID_TIMESTAMP を送出する', () => {
    const body = createSampleBody(8);

    expectFilmError(
      () => encodeFilm({ createdAt: Number.NaN, mimeCode: 1, imageData: body }),
      'INVALID_TIMESTAMP',
    );
    expectFilmError(
      () => encodeFilm({ createdAt: Number.POSITIVE_INFINITY, mimeCode: 1, imageData: body }),
      'INVALID_TIMESTAMP',
    );
    expectFilmError(
      () => encodeFilm({ createdAt: -1, mimeCode: 1, imageData: body }),
      'INVALID_TIMESTAMP',
    );

    // デコード時に BigUint64 が MAX_SAFE_INTEGER を超える場合も INVALID_TIMESTAMP
    const overflowTimestampBytes = encodeFilm({
      createdAt: 1_700_000_000_000,
      mimeCode: 1,
      imageData: body,
    });
    const view = new DataView(overflowTimestampBytes.buffer);
    view.setBigUint64(8, BigInt(Number.MAX_SAFE_INTEGER) + 1n, false);
    expectFilmError(() => decodeFilm(overflowTimestampBytes), 'INVALID_TIMESTAMP');
  });

  it('incrementFilmViewCount は閲覧回数を加算し、32..末尾の画像本体バイト列を一切改変しない', () => {
    const body = createSampleBody(128);
    const original = encodeFilm({
      createdAt: 1_700_000_000_000,
      viewCount: 7,
      seed: 0x0badf00d,
      mimeCode: 1,
      imageData: body,
    });
    const snapshotBefore = original.slice();

    const updated = incrementFilmViewCount(original);
    expect(updated.header.viewCount).toBe(8);
    expect(updated.header.createdAt).toBe(1_700_000_000_000);
    expect(updated.header.seed).toBe(0x0badf00d);

    // 入力バッファ自体は変更されていないこと
    expect(original).toEqual(snapshotBefore);

    // 画像本体（32..末尾）がバイト単位で完全一致すること
    expect(updated.bytes.slice(FILM_HEADER_SIZE)).toEqual(body);

    // 16..19 以外のヘッダー領域も完全一致すること
    expect(updated.bytes.slice(0, 16)).toEqual(original.slice(0, 16));
    expect(updated.bytes.slice(20, 32)).toEqual(original.slice(20, 32));

    // 再デコード結果も一致すること
    const reDecoded = decodeFilm(updated.bytes);
    expect(reDecoded.header.viewCount).toBe(8);
    expect(reDecoded.imageData).toEqual(body);
  });

  it('incrementFilmViewCount は Uint32 上限（0xFFFFFFFF）を超えないようクランプする', () => {
    const body = createSampleBody(16);
    const nearMax = encodeFilm({
      createdAt: 1_700_000_000_000,
      viewCount: MAX_UINT32 - 2,
      seed: 42,
      mimeCode: 2,
      imageData: body,
    });

    const step1 = incrementFilmViewCount(nearMax, 5);
    expect(step1.header.viewCount).toBe(MAX_UINT32);

    const step2 = incrementFilmViewCount(step1.bytes, 1);
    expect(step2.header.viewCount).toBe(MAX_UINT32);
    expect(decodeFilm(step2.bytes).header.viewCount).toBe(MAX_UINT32);
  });

  it('updateFilmSeed はシード指定更新・自動再抽選の双方で他ヘッダーと画像本体を非破壊保持する', () => {
    const body = createSampleBody(96);
    const original = encodeFilm({
      createdAt: 1_700_000_000_000,
      viewCount: 5,
      seed: 0x11223344,
      mimeCode: 3,
      imageData: body,
    });
    const snapshotBefore = original.slice();

    // シード明示指定
    const explicit = updateFilmSeed(original, 0xaabbccdd);
    expect(explicit.header.seed).toBe(0xaabbccdd);
    expect(explicit.header.viewCount).toBe(5);
    expect(explicit.header.createdAt).toBe(1_700_000_000_000);
    expect(explicit.bytes.slice(FILM_HEADER_SIZE)).toEqual(body);
    expect(explicit.bytes.slice(0, 20)).toEqual(original.slice(0, 20));
    expect(explicit.bytes.slice(24, 32)).toEqual(original.slice(24, 32));
    expect(original).toEqual(snapshotBefore);

    // ランダム再抽選（必ず元と異なるシードになる）
    const rerolled = updateFilmSeed(original);
    expect(rerolled.header.seed).not.toBe(0x11223344);
    expect(rerolled.bytes.slice(FILM_HEADER_SIZE)).toEqual(body);
    expect(decodeFilm(rerolled.bytes).header.seed).toBe(rerolled.header.seed);
  });

  it('setFilmViewCount は指定値設定・Uint32上限クランプ・画像本体非破壊を行う', () => {
    const body = createSampleBody(64);
    const original = encodeFilm({
      createdAt: 1_700_000_000_000,
      viewCount: 2,
      seed: 0x55667788,
      mimeCode: 1,
      imageData: body,
    });

    const updated = setFilmViewCount(original, 10);
    expect(updated.header.viewCount).toBe(10);
    expect(updated.bytes.slice(FILM_HEADER_SIZE)).toEqual(body);
    expect(decodeFilm(updated.bytes).header.viewCount).toBe(10);

    const clamped = setFilmViewCount(original, MAX_UINT32 + 100);
    expect(clamped.header.viewCount).toBe(MAX_UINT32);
    expectFilmError(() => setFilmViewCount(original, -1), 'ENCODE_ERROR');
  });
});
