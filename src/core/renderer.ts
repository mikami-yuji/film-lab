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
}

/** バウンディングボックス最適化済みの「触れた跡」パラメータ */
interface PreparedTouchMark {
  x: number;
  y: number;
  baseRadius: number;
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

/** 和紙滲みノイズの格子サイズ */
const WASHI_GRID_SIZE = 24;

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
 * 決定的な 2D 和紙滲みノイズ格子を生成する。
 */
function createWashiNoiseGrid(seed: number, gridW: number, gridH: number): Float32Array {
  const prng = createPrng((seed ^ 0x4f7a31b9) >>> 0);
  const grid = new Float32Array(gridW * gridH);
  for (let i = 0; i < grid.length; i += 1) {
    grid[i] = prng();
  }
  return grid;
}

/**
 * 2D 和紙滲みノイズ格子をバイリニア＋スムーズステップ補間でサンプリングする。
 */
function sampleWashiNoise(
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
 * 触れた跡（TouchMark）一覧から、空間カリング用バウンディングボックスと
 * 局所時間進行パラメータを事前計算する。
 */
function prepareTouchMarks(
  touchMarks: ReadonlyArray<TouchMark> | undefined,
  currentView: number,
  aspect: number,
): PreparedTouchMark[] {
  if (!touchMarks || touchMarks.length === 0) {
    return [];
  }

  const prepared: PreparedTouchMark[] = [];
  const safeAspect = Math.max(0.1, aspect);

  for (const mark of touchMarks) {
    if (!Number.isFinite(mark.x) || !Number.isFinite(mark.y)) {
      continue;
    }
    const safeAtView = Number.isFinite(mark.atView) ? Math.max(0, mark.atView) : 0;
    const age = Math.max(0, currentView - safeAtView);
    const baseRadius = 0.052 + Math.min(8, age) * 0.014;
    const timeAdvance = Math.min(0.45, 0.20 + age * 0.045);

    // 和紙ノイズ係数 (0.72 + 0.56 * 1.0 = 1.28) に余裕を持たせた 1.32 倍でカリング領域を確定
    const maxRadius = baseRadius * 1.32;
    const maxRx = maxRadius / safeAspect;
    const clampedX = clampRange(mark.x, 0, 1);
    const clampedY = clampRange(mark.y, 0, 1);

    prepared.push({
      x: clampedX,
      y: clampedY,
      baseRadius,
      timeAdvance,
      minNx: clampedX - maxRx,
      maxNx: clampedX + maxRx,
      minNy: clampedY - maxRadius,
      maxNy: clampedY + maxRadius,
    });
  }

  return prepared;
}

/**
 * 「記憶が薄れていく」ピクセル単位エフェクトを適用する純粋関数。
 * 元配列 `sourcePixels` は一切変更せず、新しい `Uint8ClampedArray` を返す。
 *
 * アルゴリズム構成:
 * - `baseDecay === 0` かつ触れた跡がない場合: 元写真と完全に同一のピクセル配列を返す。
 * - 触れた跡がある場合: 和紙に水が滲むような 2D ノイズ境界の内側だけ局所的に時間（`touchAdvance`）が進み、
 *   周囲より一足先に色抜け・ピントの甘さ（`softSourcePixels` ブレンド）・淡い光への溶け込みが進行する。
 *   触れていない領域は `localDecay = baseDecay` のまま一切影響を受けない。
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
  const preparedMarks = prepareTouchMarks(options.touchMarks, currentView, aspect);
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

  const washiGrid = hasMarks
    ? createWashiNoiseGrid(options.seed, WASHI_GRID_SIZE, WASHI_GRID_SIZE)
    : null;

  const invW = safeWidth > 1 ? 1 / (safeWidth - 1) : 0;
  const invH = safeHeight > 1 ? 1 / (safeHeight - 1) : 0;
  let rngState = options.seed >>> 0;

  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    let r = sourcePixels[offset];
    let g = sourcePixels[offset + 1];
    let b = sourcePixels[offset + 2];

    // 1. 触れた場所だけの局所的な時間進行（和紙のような不規則な滲み境界）
    let touchAdvance = 0;
    if (hasMarks && washiGrid) {
      const px = i % safeWidth;
      const py = Math.floor(i / safeWidth);
      const nx = px * invW;
      const ny = py * invH;

      let washiSampled = -1;
      for (let m = 0; m < preparedMarks.length; m += 1) {
        const mark = preparedMarks[m];
        if (nx < mark.minNx || nx > mark.maxNx || ny < mark.minNy || ny > mark.maxNy) {
          continue;
        }
        if (washiSampled < 0) {
          washiSampled = sampleWashiNoise(
            washiGrid,
            WASHI_GRID_SIZE,
            WASHI_GRID_SIZE,
            nx,
            ny,
          );
        }

        const effectiveRadius = mark.baseRadius * (0.72 + 0.56 * washiSampled);
        const dx = (nx - mark.x) * aspect;
        const dy = ny - mark.y;
        const distSq = dx * dx + dy * dy;
        const radSq = effectiveRadius * effectiveRadius;
        if (distSq < radSq) {
          const ratioSq = distSq / radSq;
          const factor = 1 - ratioSq;
          const w = factor * factor;
          touchAdvance = Math.min(1, 1 - (1 - touchAdvance) * (1 - w * mark.timeAdvance));
        }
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

    // 2. 触れた場所だけ局所的にピントを甘くする（softSourcePixels との滑らかなブレンド）
    if (touchAdvance > 0 && softPixels) {
      const blurMix = Math.min(1, Math.pow(touchAdvance, 0.9) * 0.95);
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
 * `decay <= 0.18` の場合はボケを適用せず元配列をそのまま返す。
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
 * キャッシュされた未加工 `ImageData` を基準に、
 * 「1回目無劣化 → 色が抜ける → ピントが甘くなる → 触れた場所が和紙のように滲みながら先に進む → 光の玉ボケが残る」
 * 記憶の薄れ表現を Canvas へ描画する。
 *
 * @param canvas 描画先 HTMLCanvasElement
 * @param decoded デコード済みの未加工画像データ
 * @param options 劣化度・シード値・閲覧回数・触れた跡を含む描画オプション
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
    // 1回目かつ触れた跡がない場合は元写真そのままを描画する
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

  // 元写真の明るい場所から抽出した光の玉ボケを重ねる
  drawBokehOrbs(context, decoded, decay, options.seed);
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
