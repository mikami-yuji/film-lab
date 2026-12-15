import type { TouchMark } from '../io/viewLedger';
import type { ParsedFilm } from '../types/film';
import { createPrng, nextUint32 } from './prng';

/** デコード済み未加工画像キャッシュ */
export interface DecodedFilmImage {
  /** 未加工の元ピクセルデータ（再描画時の基準キャッシュ） */
  imageData: ImageData;
  /** 画像の幅（px） */
  width: number;
  /** 画像の高さ（px） */
  height: number;
}

/** フィルムエフェクト描画オプション */
export interface RenderOptions {
  /** 経年劣化レベル（0.0〜1.0） */
  decay: number;
  /** 決定性シード */
  seed: number;
  /** 現在の閲覧回数（触れた跡の時間進行計算に使用） */
  viewCount?: number;
  /** 写真に触れた（クリック・なぞりした）位置の記録一覧 */
  touchMarks?: ReadonlyArray<TouchMark>;
  /** 局所ピントぼけ用の事前ぼかし済み RGBA ピクセル配列 */
  softSourcePixels?: Uint8ClampedArray;
  /** 触れた跡全体の強度スケール（0.0〜1.0、省略時は 1.0） */
  touchIntensityScale?: number;
  /** 新規追加された接触点のみ段階再生する場合の開始インデックス */
  newTouchStartIndex?: number;
  /** newTouchStartIndex 以降の接触点に適用する強度スケール（0.0〜1.0） */
  newTouchIntensityScale?: number;
}

/** バウンディングボックス最適化済みの「触れた跡」ガウスパラメータ */
interface PreparedTouchMark {
  x: number;
  y: number;
  invSigmaSqScaled: number;
  invCutoffSq: number;
  timeAdvance: number;
  minNx: number;
  maxNx: number;
  minNy: number;
  maxNy: number;
}

/** 元写真の明るい領域から抽出された光の玉ボケ */
interface BokehOrbSpec {
  xRatio: number;
  yRatio: number;
  radiusRatio: number;
  rgb: readonly [number, number, number];
  maxAlpha: number;
  appearAt: number;
}

/** 記憶が薄れた先に到達する淡い乳白色の光 */
const MEMORY_LIGHT_RGB: readonly [number, number, number] = [244, 241, 235];

/** 2オクターブ fBm ノイズの格子サイズ */
const COARSE_GRID_SIZE = 20;
const FINE_GRID_SIZE = 44;

/**
 * 劣化係数を 0.0〜1.0 に安全にクランプする。
 */
function clampDecay(decay: number): number {
  if (!Number.isFinite(decay)) {
    return 0;
  }
  return Math.min(1, Math.max(0, decay));
}

/**
 * 数値を指定範囲へクランプする。
 */
function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 決定的な 2D バリューノイズ格子を生成する。
 */
function createNoiseGrid(seed: number, gridW: number, gridH: number): Float32Array {
  const prng = createPrng(seed >>> 0);
  const grid = new Float32Array(gridW * gridH);
  for (let i = 0; i < grid.length; i += 1) {
    grid[i] = prng();
  }
  return grid;
}

/**
 * 2D バリューノイズ格子をバイリニア＋スムーズステップ補間でサンプリングする。
 */
function sampleNoiseGrid(
  grid: Float32Array,
  gridW: number,
  gridH: number,
  nx: number,
  ny: number,
): number {
  const fx = clampRange(nx, 0, 1) * (gridW - 1);
  const fy = clampRange(ny, 0, 1) * (gridH - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(gridW - 1, x0 + 1);
  const y1 = Math.min(gridH - 1, y0 + 1);

  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);

  const v00 = grid[y0 * gridW + x0];
  const v10 = grid[y0 * gridW + x1];
  const v01 = grid[y1 * gridW + x0];
  const v11 = grid[y1 * gridW + x1];

  const top = v00 + (v10 - v00) * sx;
  const bottom = v01 + (v11 - v01) * sx;
  return top + (bottom - top) * sy;
}

/**
 * パース済み `.film` データ内の画像本体をデコードし、
 * 再描画キャッシュ用の未加工 `ImageData` を生成する。
 *
 * @param parsed `decodeFilm` で取得したパース済みデータ
 * @returns 未加工の `ImageData` と画像寸法
 */
export async function decodeFilmImageToImageData(
  parsed: ParsedFilm,
): Promise<DecodedFilmImage> {
  if (!parsed || !(parsed.imageData instanceof Uint8Array) || parsed.imageData.byteLength === 0) {
    throw new Error('フィルム画像データが空のためデコードできません。');
  }
  if (typeof createImageBitmap !== 'function') {
    throw new Error('このブラウザ環境は createImageBitmap に対応していません。');
  }
  if (typeof document === 'undefined') {
    throw new Error('Canvas を利用できない環境のため画像をデコードできません。');
  }

  const safeBytes = new Uint8Array(parsed.imageData);
  const blob = new Blob([safeBytes], { type: parsed.header.mimeType });

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch (error: unknown) {
    throw new Error(
      'フィルム画像データのデコードに失敗しました。画像本体が破損しているか未対応の形式です。',
      { cause: error },
    );
  }

  try {
    const width = bitmap.width;
    const height = bitmap.height;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error('デコードされたフィルム画像のサイズが不正です。');
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('Canvas 2D コンテキストの取得に失敗しました。');
    }

    context.drawImage(bitmap, 0, 0, width, height);
    const imageData = context.getImageData(0, 0, width, height);

    return {
      imageData,
      width,
      height,
    };
  } finally {
    bitmap.close();
  }
}

/**
 * ドラッグ操作中のリアルタイム描画を軽快にするため、長辺が maxLongEdge を超える画像を
 * 一時的に縮小した作業用 DecodedFilmImage を返す。すでに maxLongEdge 以下ならそのまま返す。
 */
export function createWorkingFilmImage(
  decoded: DecodedFilmImage,
  maxLongEdge: number = 720,
): DecodedFilmImage {
  const longEdge = Math.max(decoded.width, decoded.height);
  if (longEdge <= maxLongEdge || typeof document === 'undefined') {
    return decoded;
  }

  const scale = maxLongEdge / longEdge;
  const targetWidth = Math.max(2, Math.round(decoded.width * scale));
  const targetHeight = Math.max(2, Math.round(decoded.height * scale));

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = decoded.width;
  srcCanvas.height = decoded.height;
  const srcCtx = srcCanvas.getContext('2d');

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = targetWidth;
  dstCanvas.height = targetHeight;
  const dstCtx = dstCanvas.getContext('2d');

  if (!srcCtx || !dstCtx) {
    return decoded;
  }

  srcCtx.putImageData(decoded.imageData, 0, 0);
  dstCtx.imageSmoothingEnabled = true;
  dstCtx.imageSmoothingQuality = 'high';
  dstCtx.drawImage(srcCanvas, 0, 0, targetWidth, targetHeight);

  return {
    imageData: dstCtx.getImageData(0, 0, targetWidth, targetHeight),
    width: targetWidth,
    height: targetHeight,
  };
}

/**
 * 触れた跡（TouchMark）一覧から、超ソフトガウス減衰・空間カリング用境界・
 * 局所時間加速量を事前計算する。
 */
function prepareTouchMarks(
  options: RenderOptions,
  currentView: number,
  aspect: number,
): PreparedTouchMark[] {
  const touchMarks = options.touchMarks;
  if (!touchMarks || touchMarks.length === 0) {
    return [];
  }

  const prepared: PreparedTouchMark[] = [];
  const safeAspect = Math.max(0.1, aspect);
  const globalScale = clampRange(options.touchIntensityScale ?? 1, 0, 1);
  const splitIndex = options.newTouchStartIndex;
  const newScale = clampRange(options.newTouchIntensityScale ?? 1, 0, 1);

  for (let i = 0; i < touchMarks.length; i += 1) {
    const mark = touchMarks[i];
    if (!Number.isFinite(mark.x) || !Number.isFinite(mark.y)) {
      continue;
    }
    const intensityScale =
      splitIndex !== undefined && i >= splitIndex ? newScale : globalScale;
    if (intensityScale <= 0) {
      continue;
    }

    const safeAtView = Number.isFinite(mark.atView) ? Math.max(0, mark.atView) : 0;
    const age = Math.max(0, currentView - safeAtView);
    const sigma = 0.085 + Math.min(8, age) * 0.015;
    const cutoffRadius = sigma * 2.15;
    const timeAdvance = Math.min(0.75, (0.48 + age * 0.055) * intensityScale);
    if (timeAdvance <= 0) {
      continue;
    }

    const maxRx = cutoffRadius / safeAspect;
    const clampedX = clampRange(mark.x, 0, 1);
    const clampedY = clampRange(mark.y, 0, 1);

    prepared.push({
      x: clampedX,
      y: clampedY,
      invSigmaSqScaled: 1 / (sigma * sigma * 0.85),
      invCutoffSq: 1 / (cutoffRadius * cutoffRadius),
      timeAdvance,
      minNx: clampedX - maxRx,
      maxNx: clampedX + maxRx,
      minNy: clampedY - cutoffRadius,
      maxNy: clampedY + cutoffRadius,
    });
  }

  return prepared;
}

/**
 * 「記憶が薄れていく」ピクセル単位エフェクトを適用する純粋関数。
 * 元配列 `sourcePixels` は一切変更せず、新しい `Uint8ClampedArray` を返す。
 *
 * アルゴリズム構成:
 * - 触れた場所の周辺では、超ソフトなガウス減衰・2オクターブ fBm 揺らぎ・写真自身の輝度追従
 *   （光が当たっていた明るい部分から先に色褪せて溶け、影は名残惜しく遅れて残る）によって
 *   局所的に時間が急速に進む。
 * - 触れていない領域は `localDecay = baseDecay` のまま影響を受けない。
 *
 * @param sourcePixels 基準の RGBA ピクセル配列
 * @param width 画像の幅（px）
 * @param height 画像の高さ（px）
 * @param options 描画オプション
 * @returns エフェクト適用後の新しい `Uint8ClampedArray`
 */
export function applyFilmPixelEffects(
  sourcePixels: Uint8ClampedArray,
  width: number,
  height: number,
  options: RenderOptions,
): Uint8ClampedArray {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) {
    throw new Error('画像の幅と高さは 0 以上の有限数である必要があります。');
  }

  const baseDecay = clampDecay(options.decay);
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const aspect = safeWidth / safeHeight;

  const currentView =
    options.viewCount !== undefined && Number.isFinite(options.viewCount)
      ? Math.max(1, Math.floor(options.viewCount))
      : Math.round(1 + baseDecay * 9);
  const preparedMarks = prepareTouchMarks(options, currentView, aspect);
  const hasMarks = preparedMarks.length > 0;

  if (baseDecay === 0 && !hasMarks) {
    return new Uint8ClampedArray(sourcePixels);
  }

  const output = new Uint8ClampedArray(sourcePixels.length);
  const pixelCount = Math.min(Math.floor(sourcePixels.length / 4), safeWidth * safeHeight);

  const softPixels =
    hasMarks &&
    options.softSourcePixels &&
    options.softSourcePixels.length >= pixelCount * 4
      ? options.softSourcePixels
      : null;

  const coarseGrid = hasMarks
    ? createNoiseGrid((options.seed ^ 0x4f7a31b9) >>> 0, COARSE_GRID_SIZE, COARSE_GRID_SIZE)
    : null;
  const fineGrid = hasMarks
    ? createNoiseGrid((options.seed ^ 0x9e3779b9) >>> 0, FINE_GRID_SIZE, FINE_GRID_SIZE)
    : null;

  const invW = safeWidth > 1 ? 1 / (safeWidth - 1) : 0;
  const invH = safeHeight > 1 ? 1 / (safeHeight - 1) : 0;
  let rngState = options.seed >>> 0;

  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    let r = sourcePixels[offset];
    let g = sourcePixels[offset + 1];
    let b = sourcePixels[offset + 2];

    // 1. 触れた場所だけの輝度追従・超ソフトガウス時間加速
    let touchAdvance = 0;
    if (hasMarks && coarseGrid && fineGrid) {
      const px = i % safeWidth;
      const py = Math.floor(i / safeWidth);
      const nx = px * invW;
      const ny = py * invH;

      let fbmSampled = -1;
      let lumaBias = 1;

      for (let m = 0; m < preparedMarks.length; m += 1) {
        const mark = preparedMarks[m];
        if (nx < mark.minNx || nx > mark.maxNx || ny < mark.minNy || ny > mark.maxNy) {
          continue;
        }

        const dx = (nx - mark.x) * aspect;
        const dy = ny - mark.y;
        const distSq = dx * dx + dy * dy;
        const edgeFade = 1 - distSq * mark.invCutoffSq;
        if (edgeFade <= 0) {
          continue;
        }

        if (fbmSampled < 0) {
          const n1 = sampleNoiseGrid(coarseGrid, COARSE_GRID_SIZE, COARSE_GRID_SIZE, nx, ny);
          const n2 = sampleNoiseGrid(fineGrid, FINE_GRID_SIZE, FINE_GRID_SIZE, nx, ny);
          fbmSampled = n1 * 0.65 + n2 * 0.35;
          const srcLumaNorm = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          // 明るい場所ほど一足先に光へ溶け、影の部分はわずかに遅れて名残を残す
          lumaBias = 0.58 + 0.72 * srcLumaNorm;
        }

        const gauss = Math.exp(-distSq * mark.invSigmaSqScaled);
        const noiseMod = 0.62 + 0.72 * fbmSampled;
        const contrib = Math.min(
          1,
          gauss * edgeFade * edgeFade * noiseMod * lumaBias * mark.timeAdvance,
        );
        touchAdvance = Math.min(1, 1 - (1 - touchAdvance) * (1 - contrib));
      }
    }

    const localDecay = Math.min(1, baseDecay + touchAdvance);

    // 32bit 安全 LCG は常に決定的に進行させる
    rngState = nextUint32(rngState);

    if (localDecay === 0) {
      output[offset] = r;
      output[offset + 1] = g;
      output[offset + 2] = b;
      output[offset + 3] = sourcePixels[offset + 3];
      continue;
    }

    // 2. 触れた場所だけ局所的にピントをほどく（softSourcePixels との滑らかなブレンド）
    if (touchAdvance > 0 && softPixels) {
      const blurMix = Math.min(1, Math.pow(touchAdvance, 0.85) * 0.98);
      r = r * (1 - blurMix) + softPixels[offset] * blurMix;
      g = g * (1 - blurMix) + softPixels[offset + 1] * blurMix;
      b = b * (1 - blurMix) + softPixels[offset + 2] * blurMix;
    }

    // 3. 色から先に忘れる（localDecay に応じた彩度低下＋中盤のほのかなセピア余韻）
    const desaturate = Math.min(1, Math.pow(localDecay, 0.72) * 1.18);
    const sepiaPhase = clampRange((localDecay - 0.08) / 0.72, 0, 1);
    const sepiaWeight = Math.sin(sepiaPhase * Math.PI) * 0.55;

    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    r = r + (luma - r) * desaturate + sepiaWeight * 7;
    g = g + (luma - g) * desaturate + sepiaWeight * 2;
    b = b + (luma - b) * desaturate - sepiaWeight * 6;

    // 4. 柔らかなハイキー化と淡い乳白色の光（MEMORY_LIGHT_RGB）への溶解
    const softLift = Math.pow(localDecay, 1.25) * 0.24;
    r = r + (238 - r) * softLift;
    g = g + (235 - g) * softLift;
    b = b + (229 - b) * softLift;

    const lightDissolve = localDecay >= 1 ? 1 : Math.pow(localDecay, 1.55) * 0.94;
    const survival = 1 - lightDissolve;
    r = r * survival + MEMORY_LIGHT_RGB[0] * lightDissolve;
    g = g * survival + MEMORY_LIGHT_RGB[1] * lightDissolve;
    b = b * survival + MEMORY_LIGHT_RGB[2] * lightDissolve;

    // 5. ごく繊細な印画紙の微粒子
    const grainAmplitude = localDecay * 6.5;
    const upperNorm = (rngState >>> 16) / 65535;
    const lowerNorm = (rngState & 0xffff) / 65535;
    const grain = (upperNorm + lowerNorm - 1) * grainAmplitude;

    output[offset] = r + grain;
    output[offset + 1] = g + grain;
    output[offset + 2] = b + grain;
    output[offset + 3] = sourcePixels[offset + 3];
  }

  for (let i = pixelCount * 4; i < sourcePixels.length; i += 1) {
    output[i] = sourcePixels[i];
  }

  return output;
}

/**
 * 2段階の高品質リサイズにより、モザイク感のない柔らかな光学風ピントぼけを生成する。
 */
function createOpticalSoftPixels(
  decoded: DecodedFilmImage,
  decay: number,
): Uint8ClampedArray {
  if (decay <= 0.18 || typeof document === 'undefined') {
    return decoded.imageData.data;
  }

  const blurT = clampRange((decay - 0.18) / 0.82, 0, 1);
  const scale = Math.max(0.035, 1 - Math.pow(blurT, 1.4) * 0.96);

  const targetW = Math.max(2, Math.round(decoded.width * scale));
  const targetH = Math.max(2, Math.round(decoded.height * scale));
  if (targetW >= decoded.width && targetH >= decoded.height) {
    return decoded.imageData.data;
  }

  const workCanvas = document.createElement('canvas');
  workCanvas.width = decoded.width;
  workCanvas.height = decoded.height;
  const workCtx = workCanvas.getContext('2d');
  if (!workCtx) {
    return decoded.imageData.data;
  }
  workCtx.putImageData(decoded.imageData, 0, 0);

  if (scale < 0.25) {
    const midScale = Math.sqrt(scale);
    const midW = Math.max(3, Math.round(decoded.width * midScale));
    const midH = Math.max(3, Math.round(decoded.height * midScale));

    const midCanvas = document.createElement('canvas');
    midCanvas.width = midW;
    midCanvas.height = midH;
    const midCtx = midCanvas.getContext('2d');

    const smallCanvas = document.createElement('canvas');
    smallCanvas.width = targetW;
    smallCanvas.height = targetH;
    const smallCtx = smallCanvas.getContext('2d');

    if (!midCtx || !smallCtx) {
      return decoded.imageData.data;
    }

    midCtx.imageSmoothingEnabled = true;
    midCtx.imageSmoothingQuality = 'high';
    midCtx.drawImage(workCanvas, 0, 0, midW, midH);

    smallCtx.imageSmoothingEnabled = true;
    smallCtx.imageSmoothingQuality = 'high';
    smallCtx.drawImage(midCanvas, 0, 0, targetW, targetH);

    midCtx.clearRect(0, 0, midW, midH);
    midCtx.drawImage(smallCanvas, 0, 0, midW, midH);

    workCtx.clearRect(0, 0, decoded.width, decoded.height);
    workCtx.imageSmoothingEnabled = true;
    workCtx.imageSmoothingQuality = 'high';
    workCtx.drawImage(midCanvas, 0, 0, decoded.width, decoded.height);

    return workCtx.getImageData(0, 0, decoded.width, decoded.height).data;
  }

  const smallCanvas = document.createElement('canvas');
  smallCanvas.width = targetW;
  smallCanvas.height = targetH;
  const smallCtx = smallCanvas.getContext('2d');
  if (!smallCtx) {
    return decoded.imageData.data;
  }

  smallCtx.imageSmoothingEnabled = true;
  smallCtx.imageSmoothingQuality = 'high';
  smallCtx.drawImage(workCanvas, 0, 0, targetW, targetH);

  workCtx.clearRect(0, 0, decoded.width, decoded.height);
  workCtx.imageSmoothingEnabled = true;
  workCtx.imageSmoothingQuality = 'high';
  workCtx.drawImage(smallCanvas, 0, 0, decoded.width, decoded.height);

  return workCtx.getImageData(0, 0, decoded.width, decoded.height).data;
}

/**
 * 元写真の明るい領域（16x12 グリッド）から 7〜11 個の光の玉ボケを決定的に抽出する。
 */
function extractBokehOrbs(decoded: DecodedFilmImage, seed: number): BokehOrbSpec[] {
  const cols = 16;
  const rows = 12;
  const cellCount = cols * rows;
  const sumLuma = new Float64Array(cellCount);
  const sumR = new Float64Array(cellCount);
  const sumG = new Float64Array(cellCount);
  const sumB = new Float64Array(cellCount);
  const counts = new Uint32Array(cellCount);

  const pixels = decoded.imageData.data;
  const { width, height } = decoded;

  const stepX = Math.max(1, Math.floor(width / 160));
  const stepY = Math.max(1, Math.floor(height / 120));

  for (let y = 0; y < height; y += stepY) {
    const gy = Math.min(rows - 1, Math.floor((y / height) * rows));
    for (let x = 0; x < width; x += stepX) {
      const gx = Math.min(cols - 1, Math.floor((x / width) * cols));
      const cellIdx = gy * cols + gx;
      const pOff = (y * width + x) * 4;
      const r = pixels[pOff];
      const g = pixels[pOff + 1];
      const b = pixels[pOff + 2];
      sumLuma[cellIdx] += 0.299 * r + 0.587 * g + 0.114 * b;
      sumR[cellIdx] += r;
      sumG[cellIdx] += g;
      sumB[cellIdx] += b;
      counts[cellIdx] += 1;
    }
  }

  const cells: Array<{
    gx: number;
    gy: number;
    luma: number;
    rgb: readonly [number, number, number];
  }> = [];

  for (let gy = 0; gy < rows; gy += 1) {
    for (let gx = 0; gx < cols; gx += 1) {
      const idx = gy * cols + gx;
      const cnt = Math.max(1, counts[idx]);
      const avgR = sumR[idx] / cnt;
      const avgG = sumG[idx] / cnt;
      const avgB = sumB[idx] / cnt;
      const orbR = Math.round(avgR * 0.28 + 255 * 0.72);
      const orbG = Math.round(avgG * 0.28 + 250 * 0.72);
      const orbB = Math.round(avgB * 0.28 + 238 * 0.72);
      cells.push({
        gx,
        gy,
        luma: sumLuma[idx] / cnt,
        rgb: [orbR, orbG, orbB],
      });
    }
  }

  cells.sort((a, b) => b.luma - a.luma);

  const prng = createPrng((seed ^ 0x91e10da5) >>> 0);
  const orbTargetCount = 7 + Math.floor(prng() * 5);
  const orbs: BokehOrbSpec[] = [];
  const candidatePoolSize = Math.min(cells.length, 32);

  for (let i = 0; i < orbTargetCount; i += 1) {
    const pickIdx =
      i < 4
        ? Math.min(candidatePoolSize - 1, i * 2 + Math.floor(prng() * 2))
        : Math.floor(prng() * candidatePoolSize);
    const cell = cells[pickIdx];
    const xRatio = clampRange((cell.gx + 0.2 + prng() * 0.6) / cols, 0.06, 0.94);
    const yRatio = clampRange((cell.gy + 0.2 + prng() * 0.6) / rows, 0.06, 0.94);

    orbs.push({
      xRatio,
      yRatio,
      radiusRatio: 0.055 + prng() * 0.11,
      rgb: cell.rgb,
      maxAlpha: 0.14 + prng() * 0.20,
      appearAt: 0.34 + prng() * 0.28,
    });
  }

  return orbs;
}

/**
 * レンズの玉ボケのような淡い光の輪を描画する。
 */
function drawBokehOrbs(
  context: CanvasRenderingContext2D,
  decoded: DecodedFilmImage,
  decay: number,
  seed: number,
): void {
  if (decay <= 0.34) {
    return;
  }

  const orbs = extractBokehOrbs(decoded, seed);
  const { width, height } = decoded;
  const diagonal = Math.hypot(width, height);

  context.save();
  context.globalCompositeOperation = 'screen';

  for (const orb of orbs) {
    if (decay <= orb.appearAt) {
      continue;
    }
    const progress = clampRange((decay - orb.appearAt) / (1 - orb.appearAt), 0, 1);
    const eased = Math.sin(progress * Math.PI * 0.5);
    const alpha = eased * orb.maxAlpha;
    const radius = diagonal * orb.radiusRatio * (0.75 + 0.35 * eased);
    const cx = orb.xRatio * width;
    const cy = orb.yRatio * height;
    const [r, g, b] = orb.rgb;

    const gradient = context.createRadialGradient(cx, cy, radius * 0.08, cx, cy, radius);
    gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.72).toFixed(3)})`);
    gradient.addColorStop(0.68, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.62).toFixed(3)})`);
    gradient.addColorStop(0.86, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.95).toFixed(3)})`);
    gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

    context.fillStyle = gradient;
    context.beginPath();
    context.arc(cx, cy, radius, 0, Math.PI * 2);
    context.fill();
  }

  context.restore();
}

/**
 * 触れた場所に残る「小さな光の記憶（局所玉ボケ）」を繊細に浮かばせる。
 * 代表点（最大 10 箇所）の元画像色を淡く帯びた光の粒を描画する。
 */
function drawTouchLightEchoes(
  context: CanvasRenderingContext2D,
  decoded: DecodedFilmImage,
  options: RenderOptions,
): void {
  const touchMarks = options.touchMarks;
  if (!touchMarks || touchMarks.length === 0) {
    return;
  }

  const globalScale = clampRange(options.touchIntensityScale ?? 1, 0, 1);
  const splitIndex = options.newTouchStartIndex;
  const newScale = clampRange(options.newTouchIntensityScale ?? 1, 0, 1);

  const selected: Array<{ x: number; y: number; scale: number; index: number }> = [];
  for (let i = touchMarks.length - 1; i >= 0 && selected.length < 10; i -= 1) {
    const mark = touchMarks[i];
    if (!Number.isFinite(mark.x) || !Number.isFinite(mark.y)) {
      continue;
    }
    const scale = splitIndex !== undefined && i >= splitIndex ? newScale : globalScale;
    if (scale <= 0.1) {
      continue;
    }
    const nx = clampRange(mark.x, 0, 1);
    const ny = clampRange(mark.y, 0, 1);
    const tooClose = selected.some((s) => Math.hypot(s.x - nx, s.y - ny) < 0.09);
    if (!tooClose) {
      selected.push({ x: nx, y: ny, scale, index: i });
    }
  }

  if (selected.length === 0) {
    return;
  }

  const { width, height } = decoded;
  const pixels = decoded.imageData.data;
  const diagonal = Math.hypot(width, height);
  const prng = createPrng((options.seed ^ 0x55aa33cc) >>> 0);

  context.save();
  context.globalCompositeOperation = 'screen';

  for (const item of selected) {
    const sx = Math.min(width - 1, Math.max(0, Math.round(item.x * (width - 1))));
    const sy = Math.min(height - 1, Math.max(0, Math.round(item.y * (height - 1))));
    const pOff = (sy * width + sx) * 4;
    const orbR = Math.round(pixels[pOff] * 0.25 + 255 * 0.75);
    const orbG = Math.round(pixels[pOff + 1] * 0.25 + 250 * 0.75);
    const orbB = Math.round(pixels[pOff + 2] * 0.25 + 238 * 0.75);

    const orbCount = 1 + (item.index % 2);
    for (let k = 0; k < orbCount; k += 1) {
      const offsetX = (prng() - 0.5) * 0.07;
      const offsetY = (prng() - 0.5) * 0.07;
      const cx = clampRange(item.x + offsetX, 0.03, 0.97) * width;
      const cy = clampRange(item.y + offsetY, 0.03, 0.97) * height;
      const radius = diagonal * (0.018 + prng() * 0.024);
      const alpha = (0.10 + prng() * 0.14) * item.scale;

      const gradient = context.createRadialGradient(cx, cy, radius * 0.1, cx, cy, radius);
      gradient.addColorStop(0, `rgba(${orbR}, ${orbG}, ${orbB}, ${(alpha * 0.65).toFixed(3)})`);
      gradient.addColorStop(0.75, `rgba(${orbR}, ${orbG}, ${orbB}, ${(alpha * 0.9).toFixed(3)})`);
      gradient.addColorStop(1, `rgba(${orbR}, ${orbG}, ${orbB}, 0)`);

      context.fillStyle = gradient;
      context.beginPath();
      context.arc(cx, cy, radius, 0, Math.PI * 2);
      context.fill();
    }
  }

  context.restore();
}

/**
 * キャッシュされた未加工 `ImageData` を基準に、
 * 記憶の薄れと「触れた場所だけの急速な時間進行」を Canvas へ描画する。
 *
 * @param canvas 描画先 HTMLCanvasElement
 * @param decoded デコード済みの未加工画像データ
 * @param options 描画オプション
 */
export function renderFilmToCanvas(
  canvas: HTMLCanvasElement,
  decoded: DecodedFilmImage,
  options: RenderOptions,
): void {
  if (!canvas) {
    throw new Error('描画対象の Canvas が指定されていません。');
  }
  if (!decoded || !decoded.imageData || decoded.width <= 0 || decoded.height <= 0) {
    throw new Error('描画元のデコード済み画像データが無効です。');
  }

  if (canvas.width !== decoded.width) {
    canvas.width = decoded.width;
  }
  if (canvas.height !== decoded.height) {
    canvas.height = decoded.height;
  }

  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('Canvas 2D コンテキストの取得に失敗しました。');
  }

  const decay = clampDecay(options.decay);
  const hasTouchMarks = Boolean(options.touchMarks && options.touchMarks.length > 0);
  if (decay === 0 && !hasTouchMarks) {
    context.putImageData(decoded.imageData, 0, 0);
    return;
  }

  const basePixels = createOpticalSoftPixels(decoded, decay);
  const softTouchPixels = hasTouchMarks
    ? decay >= 0.72
      ? basePixels
      : createOpticalSoftPixels(decoded, Math.max(decay, 0.72))
    : undefined;

  const processedPixels = applyFilmPixelEffects(
    basePixels,
    decoded.width,
    decoded.height,
    {
      ...options,
      softSourcePixels: softTouchPixels,
    },
  );

  const outputImageData = context.createImageData(decoded.width, decoded.height);
  outputImageData.data.set(processedPixels);
  context.putImageData(outputImageData, 0, 0);

  drawBokehOrbs(context, decoded, decay, options.seed);
  drawTouchLightEchoes(context, decoded, options);
}

/**
 * 現在の Canvas 描画内容を PNG Blob として書き出す。
 */
export function exportCanvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  if (!canvas) {
    return Promise.reject(new Error('PNG 出力対象の Canvas が指定されていません。'));
  }

  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob === null) {
          reject(new Error('Canvas から PNG 画像の生成に失敗しました。'));
          return;
        }
        resolve(blob);
      }, 'image/png');
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      reject(new Error(`PNG エクスポート中にエラーが発生しました: ${reason}`));
    }
  });
}
