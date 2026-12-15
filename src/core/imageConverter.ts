import type { FilmMimeType, ParsedFilm } from '../types/film';
import { decodeFilm, encodeFilm } from './filmFormat';
import { generateRandomSeed } from './prng';

/** リサイズ後の長辺最大サイズ（px） */
export const MAX_LONG_EDGE = 1400;

/** .film 格納時の JPEG 圧縮品質 */
export const JPEG_QUALITY = 0.85;

/** 変換後の .film 生成結果 */
export interface ConvertedFilmResult {
  /** 生成された .film バイナリ全体 */
  bytes: Uint8Array;
  /** デコード済みメタデータおよび画像本体 */
  parsed: ParsedFilm;
  /** 格納画像の幅（px） */
  width: number;
  /** 格納画像の高さ（px） */
  height: number;
}

/** 変換元として受け付ける画像 MIME タイプ一覧 */
const SUPPORTED_INPUT_MIMES: ReadonlySet<FilmMimeType> = new Set<FilmMimeType>([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

/**
 * 長辺が maxLongEdge を超える場合にアスペクト比を維持して縮小サイズを計算する。
 * maxLongEdge 以下の場合は元のサイズを維持し、最小サイズは 1px 未満にならないよう保証する。
 *
 * @param width 元画像の幅（px）
 * @param height 元画像の高さ（px）
 * @param maxLongEdge 長辺の最大許容サイズ（既定値: MAX_LONG_EDGE）
 * @returns リサイズ後の幅と高さ
 */
export function calculateResizedDimensions(
  width: number,
  height: number,
  maxLongEdge: number = MAX_LONG_EDGE,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('画像の幅と高さは 0 より大きい有限の数値である必要があります。');
  }
  if (!Number.isFinite(maxLongEdge) || maxLongEdge < 1) {
    throw new Error('最大長辺サイズは 1 以上の有限の数値である必要があります。');
  }

  const normalizedMax = Math.floor(maxLongEdge);
  const longEdge = Math.max(width, height);

  if (longEdge <= normalizedMax) {
    return {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
  }

  const scale = normalizedMax / longEdge;
  if (width >= height) {
    return {
      width: Math.max(1, normalizedMax),
      height: Math.max(1, Math.round(height * scale)),
    };
  }

  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, normalizedMax),
  };
}

/**
 * Canvas の内容を Blob へ非同期変換するヘルパー。
 *
 * @param canvas 出力元の HTMLCanvasElement
 * @param mimeType 出力 MIME タイプ
 * @param quality 圧縮品質（0〜1）
 * @returns 生成された Blob
 */
function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob === null) {
            reject(new Error('Canvas からの画像バイナリ生成に失敗しました。'));
            return;
          }
          resolve(blob);
        },
        mimeType,
        quality,
      );
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      reject(new Error(`Canvas の Blob 変換中にエラーが発生しました: ${reason}`));
    }
  });
}

/**
 * 入力 Blob の MIME タイプを正規化し、対応形式かどうかを検証する。
 *
 * @param file 入力画像 Blob
 * @returns 検証済みの MIME タイプ
 */
function validateInputImageBlob(file: Blob): FilmMimeType {
  if (!(file instanceof Blob)) {
    throw new Error('有効な画像ファイル（Blob）が指定されていません。');
  }
  if (file.size <= 0) {
    throw new Error('画像ファイルが空です。');
  }

  const normalizedMime = file.type.trim().toLowerCase();
  if (!SUPPORTED_INPUT_MIMES.has(normalizedMime as FilmMimeType)) {
    const label = normalizedMime !== '' ? normalizedMime : '不明';
    throw new Error(
      `未対応の画像形式です（${label}）。JPEG / PNG / WebP のみ変換できます。`,
    );
  }

  return normalizedMime as FilmMimeType;
}

/**
 * 通常画像（JPEG / PNG / WebP）を長辺最大 1400px・JPEG(0.85) に最適化し、
 * 独自バイナリ形式 `.film`（初期閲覧回数 0・ランダムシード付き）へ変換する。
 *
 * @param file 変換元の画像ファイル（File または Blob）
 * @returns 生成された .film バイト列とパース結果、および出力解像度
 */
export async function convertImageFileToFilm(file: Blob): Promise<ConvertedFilmResult> {
  validateInputImageBlob(file);

  if (typeof createImageBitmap !== 'function') {
    throw new Error('このブラウザ環境は createImageBitmap に対応していません。');
  }
  if (typeof document === 'undefined') {
    throw new Error('Canvas を利用できない環境のため画像を変換できません。');
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`画像ファイルの読み込みに失敗しました: ${reason}`, { cause: error });
  }

  try {
    if (
      !Number.isFinite(bitmap.width) ||
      !Number.isFinite(bitmap.height) ||
      bitmap.width <= 0 ||
      bitmap.height <= 0
    ) {
      throw new Error('読み込んだ画像のサイズが無効です。');
    }

    const { width, height } = calculateResizedDimensions(
      bitmap.width,
      bitmap.height,
      MAX_LONG_EDGE,
    );

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('Canvas 2D コンテキストの取得に失敗しました。');
    }

    // 透過 PNG 等を JPEG 変換した際に透明領域が黒化するのを防ぐため白背景で下塗りする
    context.fillStyle = '#FFFFFF';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);

    const jpegBlob = await canvasToBlob(canvas, 'image/jpeg', JPEG_QUALITY);
    const jpegBuffer = await jpegBlob.arrayBuffer();
    const jpegBytes = new Uint8Array(jpegBuffer);

    if (jpegBytes.byteLength === 0) {
      throw new Error('JPEG 画像のエンコード結果が空になりました。');
    }

    const bytes = encodeFilm({
      createdAt: Date.now(),
      viewCount: 0,
      seed: generateRandomSeed(),
      mimeCode: 1,
      imageData: jpegBytes,
    });
    const parsed = decodeFilm(bytes);

    return {
      bytes,
      parsed,
      width,
      height,
    };
  } finally {
    // GPU/デコードメモリリークを防ぐため例外発生時も必ず解放する
    bitmap.close();
  }
}
