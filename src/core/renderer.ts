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
  /** フィルム粒子・崩壊タイプ・オーバーレイの決定性シード */
  seed: number;
}

/** シードから割り当てられる4つの劇的な崩壊アーキタイプ */
export type FilmDecayArchetype =
  | 'burn-erosion'
  | 'gravity-melt'
  | 'memory-ghost'
  | 'film-slip';

/** シード値から決定的に生成されるフィルム個体別の劣化プロファイル */
export interface FilmDecayProfile {
  /** 崩壊アーキタイプ ID */
  archetype: FilmDecayArchetype;
  /** 崩壊アーキタイプの日本語ラベル */
  archetypeLabel: string;
  /** サブ個性を表すムードラベル */
  moodLabel: string;
  /** サブ演出の分岐フラグ */
  variantFlag: boolean;
  /** カラーシフト R */
  tintR: number;
  /** カラーシフト G */
  tintG: number;
  /** カラーシフト B */
  tintB: number;
  /** 最大粒子ノイズ振幅 */
  grainAmplitudeMax: number;
  /** 周辺減光中心の横ズレ比（-0.12〜+0.12） */
  vignetteOffsetX: number;
  /** 周辺減光中心の縦ズレ比（-0.12〜+0.12） */
  vignetteOffsetY: number;
  /** 像の滲み・溶解が始まる decay しきい値 */
  blurStartDecay: number;
  /** 火種 X 座標（burn-erosion 用） */
  emberX: number;
  /** 火種 Y 座標（burn-erosion 用） */
  emberY: number;
  /** 第二火種 X 座標（burn-erosion 用） */
  ember2X: number;
  /** 第二火種 Y 座標（burn-erosion 用） */
  ember2Y: number;
  /** 横うねり位相（gravity-melt 用） */
  meltWavePhase: number;
  /** コマズレ方向（film-slip 用: 0=左, 1=右, 2=上, 3=下） */
  slipDirection: number;
  /** 多重露光ゴーストのオフセット X 比（film-slip 用） */
  ghostOffsetX: number;
  /** 多重露光ゴーストのオフセット Y 比（film-slip 用） */
  ghostOffsetY: number;
}

/** 光漏れレイヤーの事前計算パラメータ */
interface LightLeakSpec {
  edge: number;
  alongRatio: number;
  radiusRatio: number;
  squash: number;
  angle: number;
  rgb: readonly [number, number, number];
  threshold: number;
  maxAlpha: number;
}

/** フィルム傷・水滴・霧ダストパラメータ */
interface DustSpec {
  xRatio: number;
  yRatio: number;
  radius: number;
  angle: number;
  stretch: number;
  isBright: boolean;
  threshold: number;
}

/** 拡張された光漏れカラーパレット */
const LIGHT_LEAK_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [255, 138, 42],
  [255, 86, 30],
  [245, 52, 28],
  [255, 84, 148],
  [255, 188, 76],
  [184, 108, 232],
];

/** 4アーキタイプの定義一覧 */
const ARCHETYPE_LIST: ReadonlyArray<{
  id: FilmDecayArchetype;
  label: string;
  moodA: string;
  moodB: string;
  blurStart: number;
}> = [
  {
    id: 'burn-erosion',
    label: '燃え尽き侵食',
    moodA: '赤熱焦げ',
    moodB: '灰化崩壊',
    blurStart: 0.88,
  },
  {
    id: 'gravity-melt',
    label: '重力メルト',
    moodA: 'セピア溶出',
    moodB: 'シアン滲み',
    blurStart: 0.56,
  },
  {
    id: 'memory-ghost',
    label: '記憶の残像',
    moodA: '銀塩スケッチ',
    moodB: '蒼白霧散',
    blurStart: 0.80,
  },
  {
    id: 'film-slip',
    label: 'コマズレ崩壊',
    moodA: '多重露光',
    moodB: 'テープ乱れ',
    blurStart: 0.68,
  },
];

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
 * シード値からそのフィルム固有の崩壊アーキタイプと個体パラメータを決定的に生成する。
 *
 * @param seed 32bit シード値
 * @returns フィルム個体別の劣化プロファイル
 */
export function buildFilmDecayProfile(seed: number): FilmDecayProfile {
  const prng = createPrng(seed);
  const archIndex = Math.floor(prng() * ARCHETYPE_LIST.length) % ARCHETYPE_LIST.length;
  const arch = ARCHETYPE_LIST[archIndex];
  const variantFlag = prng() >= 0.5;

  let tintR = (prng() - 0.5) * 14;
  let tintG = (prng() - 0.5) * 10;
  let tintB = (prng() - 0.5) * 14;

  if (arch.id === 'burn-erosion') {
    tintR += 16;
    tintG += 6;
    tintB -= 18;
  } else if (arch.id === 'gravity-melt') {
    if (variantFlag) {
      tintR -= 10;
      tintG += 8;
      tintB += 12;
    } else {
      tintR += 14;
      tintG += 8;
      tintB -= 16;
    }
  } else if (arch.id === 'memory-ghost') {
    tintR -= 6;
    tintG += 2;
    tintB += 14;
  } else {
    tintR += 10;
    tintG -= 6;
    tintB += 8;
  }

  return {
    archetype: arch.id,
    archetypeLabel: arch.label,
    moodLabel: variantFlag ? arch.moodB : arch.moodA,
    variantFlag,
    tintR,
    tintG,
    tintB,
    grainAmplitudeMax: 30 + prng() * 34,
    vignetteOffsetX: (prng() - 0.5) * 0.24,
    vignetteOffsetY: (prng() - 0.5) * 0.24,
    blurStartDecay: arch.blurStart,
    emberX: 0.15 + prng() * 0.7,
    emberY: 0.15 + prng() * 0.7,
    ember2X: prng() > 0.5 ? prng() * 0.22 : 0.78 + prng() * 0.22,
    ember2Y: prng() > 0.5 ? prng() * 0.22 : 0.78 + prng() * 0.22,
    meltWavePhase: prng() * Math.PI * 2,
    slipDirection: Math.floor(prng() * 4) % 4,
    ghostOffsetX: (prng() > 0.5 ? 1 : -1) * (0.04 + prng() * 0.08),
    ghostOffsetY: (prng() - 0.5) * 0.05,
  };
}

/**
 * シード値に対応するフィルム劣化傾向の日本語ラベルを返す。
 *
 * @param seed 32bit シード値
 * @returns 「崩壊タイプ（サブ個性）」形式の文字列
 */
export function describeFilmDecayProfile(seed: number): string {
  const profile = buildFilmDecayProfile(seed);
  return `${profile.archetypeLabel}（${profile.moodLabel}）`;
}

/**
 * 決定的な 2D バリューノイズ格子を生成する。
 */
function createValueNoiseGrid(seed: number, gridW: number, gridH: number): Float32Array {
  const prng = createPrng(seed);
  const grid = new Float32Array(gridW * gridH);
  for (let i = 0; i < grid.length; i += 1) {
    grid[i] = prng();
  }
  return grid;
}

/**
 * 2D バリューノイズ格子をバイリニア補間＋スムーズステップで滑らかにサンプリングする。
 */
function sampleValueNoiseGrid(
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
 * アニメーション描画向けに長辺が maxLongEdge を超える画像を軽量縮小したキャッシュを返す。
 * すでに maxLongEdge 以下の場合は元オブジェクトをそのまま返す。
 */
export function createDownscaledFilmImage(
  decoded: DecodedFilmImage,
  maxLongEdge: number = 560,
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
 * 常時適用するトイカメラ基礎トーンを適用した作業バッファを作る。
 */
function buildBaseToyCameraBuffer(
  sourcePixels: Uint8ClampedArray,
  pixelCount: number,
): Float32Array {
  const base = new Float32Array(pixelCount * 3);
  const baseContrast = 1.08;
  const baseWarmR = 5;
  const baseWarmG = 2;
  const baseWarmB = -5;

  for (let i = 0; i < pixelCount; i += 1) {
    const srcOff = i * 4;
    const dstOff = i * 3;
    const r = (sourcePixels[srcOff] - 128) * baseContrast + 128 + baseWarmR;
    const g = (sourcePixels[srcOff + 1] - 128) * baseContrast + 128 + baseWarmG;
    const b = (sourcePixels[srcOff + 2] - 128) * baseContrast + 128 + baseWarmB;

    base[dstOff] = r < 0 ? 0 : r > 255 ? 255 : r;
    base[dstOff + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
    base[dstOff + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
  }
  return base;
}

/**
 * ① 燃え尽き侵食（burn-erosion）:
 * 画面の4辺およびシード配置の火種から、fBm ノイズのギザギザな輪郭で焼け焦げ・赤熱縁・炭化灰へ侵食する。
 * `decay = 1.0` では全領域の margin が 0 以下となり、炭と灰だけが残る。
 */
function applyBurnErosion(
  base: Float32Array,
  sourcePixels: Uint8ClampedArray,
  output: Uint8ClampedArray,
  width: number,
  height: number,
  decay: number,
  seed: number,
  profile: FilmDecayProfile,
): void {
  const coarse = createValueNoiseGrid((seed ^ 0x13579bdf) >>> 0, 22, 22);
  const fine = createValueNoiseGrid((seed ^ 0x2468ace0) >>> 0, 48, 48);

  const threshold = Math.pow(decay, 1.12) * 1.16;
  const grainAmp = decay * profile.grainAmplitudeMax;
  let rngState = seed >>> 0;

  for (let y = 0; y < height; y += 1) {
    const ny = y / Math.max(1, height - 1);
    const edgeDistY = Math.min(ny, 1 - ny);

    for (let x = 0; x < width; x += 1) {
      const nx = x / Math.max(1, width - 1);
      const edgeDistX = Math.min(nx, 1 - nx);

      // 4辺からの距離 + 火種点からの距離
      const borderDist = Math.min(edgeDistX, edgeDistY) * 2.0; // [0..1]
      const hotspot1 = Math.hypot(nx - profile.emberX, ny - profile.emberY) * 1.15;
      const hotspot2 = Math.hypot(nx - profile.ember2X, ny - profile.ember2Y) * 1.35;
      const baseDist = Math.min(borderDist, hotspot1, hotspot2);

      // 2オクターブ fBm でギザギザした紙の燃え輪郭を生成
      const n1 = sampleValueNoiseGrid(coarse, 22, 22, nx, ny);
      const n2 = sampleValueNoiseGrid(fine, 48, 48, nx, ny);
      const fbm = n1 * 0.68 + n2 * 0.32;

      const burnField = clampRange(baseDist * 0.62 + fbm * 0.38, 0, 1);
      const margin = burnField - threshold;

      rngState = nextUint32(rngState);
      const triNoise = ((rngState >>> 16) / 65535 + (rngState & 0xffff) / 65535 - 1);

      const idx = y * width + x;
      const bOff = idx * 3;
      const outOff = idx * 4;

      let r = base[bOff];
      let g = base[bOff + 1];
      let b = base[bOff + 2];

      if (margin > 0.16) {
        // 未燃域：温かいセピア褪色とフィルム粒子で鮮明に対比を残す
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const fade = decay * 0.32;
        r = r + (luma - r) * fade + decay * profile.tintR * 0.65;
        g = g + (luma - g) * fade + decay * profile.tintG * 0.65;
        b = b + (luma - b) * fade + decay * profile.tintB * 0.65;
        const grain = triNoise * grainAmp * 0.7;
        r += grain;
        g += grain;
        b += grain;
      } else if (margin > 0.05) {
        // スコーチ帯：紙が茶褐色に焦げて暗くなる
        const scorchT = 1 - (margin - 0.05) / 0.11;
        r = r * (1 - scorchT * 0.68) + 64 * scorchT + triNoise * 16;
        g = g * (1 - scorchT * 0.78) + 34 * scorchT + triNoise * 12;
        b = b * (1 - scorchT * 0.88) + 14 * scorchT + triNoise * 10;
      } else if (margin > 0) {
        // 赤熱・オレンジの焼け縁（ember edge）
        const emberT = 1 - margin / 0.05;
        const glow = Math.sin(emberT * Math.PI);
        if (profile.variantFlag) {
          // 灰化サブ個性：白っぽい高温灰縁
          r = 165 + glow * 75 + triNoise * 26;
          g = 110 + glow * 70 + triNoise * 22;
          b = 64 + glow * 40 + triNoise * 18;
        } else {
          // 赤熱焦げサブ個性：鮮やかな炎オレンジ
          r = 215 + glow * 40 + triNoise * 24;
          g = 76 + glow * 86 + triNoise * 20;
          b = 18 + glow * 26 + triNoise * 14;
        }
      } else {
        // 完全に焼け落ちた炭・灰テクスチャ
        const ashSpeck = (rngState & 0xff) > 236 ? 42 : 0;
        const ashBase = profile.variantFlag ? 34 : 18;
        const charVar = fbm * 18 + triNoise * 16 + ashSpeck;
        r = ashBase + charVar;
        g = ashBase - 2 + charVar * 0.92;
        b = ashBase - 3 + charVar * 0.85;
      }

      output[outOff] = r;
      output[outOff + 1] = g;
      output[outOff + 2] = b;
      output[outOff + 3] = sourcePixels[outOff + 3];
    }
  }
}

/**
 * ② 重力メルト（gravity-melt）:
 * ピクセルが重力方向（下向き）に垂れ落ち、列ごとの指数平滑化で絵具のように溶け混ざる。
 * `decay > 0.72` で化学溶出カラーへ完全に溶け合い、最後は抽象的な縦筋だけが残る。
 */
function applyGravityMelt(
  base: Float32Array,
  sourcePixels: Uint8ClampedArray,
  output: Uint8ClampedArray,
  width: number,
  height: number,
  decay: number,
  seed: number,
  profile: FilmDecayProfile,
): void {
  const prng = createPrng((seed ^ 0x51a7c0de) >>> 0);
  const dripSpeed = new Float32Array(width);
  const colDelay = new Float32Array(width);

  // 滑らかな縦筋と突発的な雫ストリークを列ごとに生成
  const streakCount = 4 + Math.floor(prng() * 7);
  const streakCenters: number[] = [];
  const streakWidths: number[] = [];
  for (let s = 0; s < streakCount; s += 1) {
    streakCenters.push(prng());
    streakWidths.push(0.012 + prng() * 0.035);
  }

  for (let x = 0; x < width; x += 1) {
    const nx = x / Math.max(1, width - 1);
    const wave =
      0.5 +
      0.26 * Math.sin(nx * Math.PI * 5 + profile.meltWavePhase) +
      0.16 * Math.cos(nx * Math.PI * 13 + profile.meltWavePhase * 1.7);
    let streakBoost = 0;
    for (let s = 0; s < streakCount; s += 1) {
      const dist = (nx - streakCenters[s]) / streakWidths[s];
      streakBoost += Math.exp(-dist * dist) * 0.75;
    }
    dripSpeed[x] = clampRange(wave * 0.65 + prng() * 0.35 + streakBoost, 0.15, 1.8);
    colDelay[x] = prng() * 0.25;
  }

  const collapseProgress = decay <= 0.72 ? 0 : Math.pow((decay - 0.72) / 0.28, 1.45);
  const imageSurvival = 1 - collapseProgress * 0.985;
  const terminalMix = 1 - imageSurvival;
  const termRgb: readonly [number, number, number] = profile.variantFlag
    ? [72, 108, 102] // シアン滲み溶出
    : [168, 142, 104]; // セピア乳剤溶出

  const grainAmp = decay * profile.grainAmplitudeMax;
  let rngState = (seed ^ 0x99887766) >>> 0;

  for (let x = 0; x < width; x += 1) {
    const colProgress = clampRange((decay - colDelay[x] * 0.4) / 0.9, 0, 1);
    const maxDropPx = Math.pow(colProgress, 1.35) * height * 0.62 * dripSpeed[x];
    // 指数平滑化係数：大きいほど絵具が下へ伸びて混ざる
    const meltFactor = clampRange(Math.pow(decay, 1.2) * 0.91, 0, 0.94);

    let emaR = base[x * 3];
    let emaG = base[x * 3 + 1];
    let emaB = base[x * 3 + 2];

    for (let y = 0; y < height; y += 1) {
      const ny = y / Math.max(1, height - 1);
      // 上部ほど垂れ始まりやすく、下部へ押し流される
      const localDrop = maxDropPx * (0.35 + 0.65 * ny);
      const lateralWave =
        Math.sin(ny * Math.PI * 4 + profile.meltWavePhase + x * 0.02) *
        Math.pow(decay, 1.6) *
        width *
        0.035;

      const srcX = clampRange(Math.round(x + lateralWave), 0, width - 1);
      const srcY = clampRange(Math.round(y - localDrop), 0, height - 1);
      const srcOff = (srcY * width + srcX) * 3;

      const sr = base[srcOff];
      const sg = base[srcOff + 1];
      const sb = base[srcOff + 2];

      emaR = emaR * meltFactor + sr * (1 - meltFactor);
      emaG = emaG * meltFactor + sg * (1 - meltFactor);
      emaB = emaB * meltFactor + sb * (1 - meltFactor);

      // 溶け出した色＋褪色シフト
      const luma = 0.299 * emaR + 0.587 * emaG + 0.114 * emaB;
      const desat = decay * 0.35;
      let r = emaR + (luma - emaR) * desat + decay * profile.tintR * 0.7;
      let g = emaG + (luma - emaG) * desat + decay * profile.tintG * 0.7;
      let b = emaB + (luma - emaB) * desat + decay * profile.tintB * 0.7;

      if (collapseProgress > 0) {
        const streakTint = (dripSpeed[x] - 0.8) * 18 * collapseProgress;
        r = r * imageSurvival + (termRgb[0] + streakTint) * terminalMix;
        g = g * imageSurvival + (termRgb[1] + streakTint * 0.9) * terminalMix;
        b = b * imageSurvival + (termRgb[2] + streakTint * 0.8) * terminalMix;
      }

      rngState = nextUint32(rngState);
      const triNoise = ((rngState >>> 16) / 65535 + (rngState & 0xffff) / 65535 - 1);
      const grain = triNoise * grainAmp * (0.6 + collapseProgress * 0.6);

      const outOff = (y * width + x) * 4;
      output[outOff] = r + grain;
      output[outOff + 1] = g + grain;
      output[outOff + 2] = b + grain;
      output[outOff + 3] = sourcePixels[outOff + 3];
    }
  }
}

/**
 * ③ 記憶の残像（memory-ghost）:
 * 色の抜けたソラリゼーション調を経て、面の情報が沈み「エッジ（輪郭線）」だけが銀白スケッチのように浮かび上がり、
 * 最期はノイズに食われて霧散して消えていく。
 */
function applyMemoryGhost(
  base: Float32Array,
  sourcePixels: Uint8ClampedArray,
  output: Uint8ClampedArray,
  width: number,
  height: number,
  decay: number,
  seed: number,
  profile: FilmDecayProfile,
): void {
  const pixelCount = width * height;
  const lumaGrid = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const bOff = i * 3;
    lumaGrid[i] = 0.299 * base[bOff] + 0.587 * base[bOff + 1] + 0.114 * base[bOff + 2];
  }

  const dissolveGrid = createValueNoiseGrid((seed ^ 0x7711aa33) >>> 0, 28, 28);

  // 面の消失進行（0.32 -> 0.86 で面が背景霧/闇へ沈む）
  const surfaceFade = clampRange((decay - 0.25) / 0.60, 0, 1);
  // 輪郭スケッチの出現と終末霧散（0.30 で立ち上がり、0.84 以降で消滅）
  const edgeRise = clampRange((decay - 0.28) / 0.30, 0, 1);
  const edgeVanish = decay <= 0.82 ? 1 : clampRange(1 - (decay - 0.82) / 0.18, 0, 1);
  const edgeStrength = edgeRise * edgeVanish;

  // 終盤の完全崩壊
  const collapseProgress = decay <= 0.78 ? 0 : Math.pow((decay - 0.78) / 0.22, 1.4);
  const baseSurvival = (1 - surfaceFade * 0.92) * (1 - collapseProgress * 0.985);

  const isFogVariant = profile.variantFlag;
  const bgRgb: readonly [number, number, number] = isFogVariant
    ? [226, 224, 218] // 蒼白霧散
    : [14, 17, 26]; // 暗黒銀塩スケッチ
  const edgeColor: readonly [number, number, number] = isFogVariant
    ? [46, 54, 68]
    : [222, 232, 248];

  const grainAmp = decay * profile.grainAmplitudeMax * 0.9;
  let rngState = (seed ^ 0x33445566) >>> 0;

  for (let y = 0; y < height; y += 1) {
    const ny = y / Math.max(1, height - 1);
    const yPrev = y > 0 ? y - 1 : 0;
    const yNext = y < height - 1 ? y + 1 : height - 1;

    for (let x = 0; x < width; x += 1) {
      const nx = x / Math.max(1, width - 1);
      const xPrev = x > 0 ? x - 1 : 0;
      const xNext = x < width - 1 ? x + 1 : width - 1;

      const idx = y * width + x;
      const bOff = idx * 3;
      const outOff = idx * 4;

      let r = base[bOff];
      let g = base[bOff + 1];
      let b = base[bOff + 2];

      // 軽いソラリゼーション（高輝度が部分的に反転する記憶の揺らぎ）
      const solarizeMix = clampRange(decay * 0.45, 0, 0.4);
      const luma = lumaGrid[idx];
      if (luma > 145) {
        const invFactor = ((luma - 145) / 110) * solarizeMix;
        r = r * (1 - invFactor) + (255 - r) * invFactor;
        g = g * (1 - invFactor) + (255 - g) * invFactor;
        b = b * (1 - invFactor) + (255 - b) * invFactor;
      }

      // 冷たく褪せたノスタルジー調
      const desat = Math.min(0.85, decay * 0.72);
      r = r + (luma - r) * desat + decay * profile.tintR * 0.6;
      g = g + (luma - g) * desat + decay * profile.tintG * 0.6;
      b = b + (luma - b) * desat + decay * profile.tintB * 0.6;

      // 高速エッジ検出（中央差分）
      const gx = Math.abs(lumaGrid[y * width + xNext] - lumaGrid[y * width + xPrev]);
      const gy = Math.abs(lumaGrid[yNext * width + x] - lumaGrid[yPrev * width + x]);
      const edgeMag = clampRange((gx + gy - 14) / 72, 0, 1);

      // 2Dノイズによる輪郭線の途切れ・霧散マスク
      const dissolveNoise = sampleValueNoiseGrid(dissolveGrid, 28, 28, nx, ny);
      const dissolveMask =
        decay <= 0.65
          ? 1
          : clampRange((dissolveNoise - (decay - 0.65) * 2.2) * 2.5 + 0.5, 0, 1);

      const finalEdge = edgeMag * edgeStrength * dissolveMask;

      // 面を背景へ沈め、輪郭スケッチを乗せる
      r = r * baseSurvival + bgRgb[0] * (1 - baseSurvival);
      g = g * baseSurvival + bgRgb[1] * (1 - baseSurvival);
      b = b * baseSurvival + bgRgb[2] * (1 - baseSurvival);

      r = r * (1 - finalEdge) + edgeColor[0] * finalEdge;
      g = g * (1 - finalEdge) + edgeColor[1] * finalEdge;
      b = b * (1 - finalEdge) + edgeColor[2] * finalEdge;

      rngState = nextUint32(rngState);
      const triNoise = ((rngState >>> 16) / 65535 + (rngState & 0xffff) / 65535 - 1);
      const grain = triNoise * grainAmp;

      output[outOff] = r + grain;
      output[outOff + 1] = g + grain;
      output[outOff + 2] = b + grain;
      output[outOff + 3] = sourcePixels[outOff + 3];
    }
  }
}

/**
 * ④ コマズレ崩壊（film-slip）:
 * RGB 色ズレ・多重露光ゴースト・水平帯の引き裂き（フィルム噛み込み／トラッキング乱れ）で崩壊する。
 */
function applyFilmSlip(
  base: Float32Array,
  sourcePixels: Uint8ClampedArray,
  output: Uint8ClampedArray,
  width: number,
  height: number,
  decay: number,
  seed: number,
  profile: FilmDecayProfile,
): void {
  const prng = createPrng((seed ^ 0x4242cafe) >>> 0);

  // 行ごとの水平ズレ・スミア（引き伸ばし）テーブルを構築
  const rowShiftX = new Float32Array(height);
  const rowTearStrength = new Float32Array(height);

  let yCursor = 0;
  while (yCursor < height) {
    const bandHeight = Math.max(2, Math.floor((0.01 + prng() * 0.065) * height));
    const bandThreshold = Math.pow(prng(), 0.9) * 0.72;
    const bandShift = (prng() > 0.5 ? 1 : -1) * (0.03 + prng() * 0.22) * width;
    const isTornBand = prng() > 0.45;
    const endY = Math.min(height, yCursor + bandHeight);

    if (decay > bandThreshold) {
      const bandProgress = (decay - bandThreshold) / (1 - bandThreshold);
      const shiftAmount = bandShift * Math.pow(bandProgress, 1.25);
      const tearAmount = isTornBand ? clampRange(bandProgress * 1.1, 0, 1) : 0;
      for (let y = yCursor; y < endY; y += 1) {
        rowShiftX[y] = shiftAmount;
        rowTearStrength[y] = tearAmount;
      }
    }
    yCursor = endY;
  }

  // RGB チャンネル分離シフト量
  const chromaShiftPx = Math.round(Math.pow(decay, 1.3) * Math.max(2, width * 0.03));
  // 多重露光ゴーストオフセット
  const ghostDx = Math.round(profile.ghostOffsetX * width * (0.4 + decay * 0.9));
  const ghostDy = Math.round(profile.ghostOffsetY * height * (0.4 + decay * 0.9));
  const ghostBlend = clampRange(decay * 0.42, 0, 0.42);

  // 終末崩壊（decay > 0.70）
  const collapseProgress = decay <= 0.70 ? 0 : Math.pow((decay - 0.70) / 0.30, 1.45);
  const imageSurvival = 1 - collapseProgress * 0.985;
  const terminalMix = 1 - imageSurvival;
  const termRgb: readonly [number, number, number] = profile.variantFlag
    ? [28, 30, 38] // テープ暗転ノイズ
    : [196, 178, 162]; // 感光オーバー露出

  const grainAmp = decay * profile.grainAmplitudeMax * (1 + collapseProgress * 0.8);
  let rngState = (seed ^ 0xdead0001) >>> 0;

  for (let y = 0; y < height; y += 1) {
    const shiftX = Math.round(rowShiftX[y]);
    const tear = rowTearStrength[y];
    const scanlineDim = profile.variantFlag && y % 3 === 0 ? 1 - decay * 0.25 : 1;

    // 引き裂き帯の横引き伸ばし用サンプル間隔
    const smearChunk = Math.max(1, Math.round(1 + tear * width * 0.14));

    for (let x = 0; x < width; x += 1) {
      const snappedX = tear > 0.15 ? Math.floor(x / smearChunk) * smearChunk : x;
      const baseX = ((snappedX + shiftX) % width + width) % width;

      const rX = clampRange(baseX - chromaShiftPx, 0, width - 1);
      const gX = clampRange(baseX, 0, width - 1);
      const bX = clampRange(baseX + chromaShiftPx, 0, width - 1);

      let r = base[(y * width + rX) * 3];
      let g = base[(y * width + gX) * 3 + 1];
      let b = base[(y * width + bX) * 3 + 2];

      // 多重露光ゴースト加算（終末崩壊前まで）
      if (ghostBlend > 0) {
        const gx = clampRange(x + ghostDx, 0, width - 1);
        const gy = clampRange(y + ghostDy, 0, height - 1);
        const gOff = (gy * width + gx) * 3;
        r = r * (1 - ghostBlend * 0.5) + base[gOff] * ghostBlend * 0.75;
        g = g * (1 - ghostBlend * 0.5) + base[gOff + 1] * ghostBlend * 0.75;
        b = b * (1 - ghostBlend * 0.5) + base[gOff + 2] * ghostBlend * 0.75;
      }

      // 褪色とカラーシフト
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const desat = decay * 0.38;
      r = (r + (luma - r) * desat + decay * profile.tintR * 0.7) * scanlineDim;
      g = (g + (luma - g) * desat + decay * profile.tintG * 0.7) * scanlineDim;
      b = (b + (luma - b) * desat + decay * profile.tintB * 0.7) * scanlineDim;

      if (collapseProgress > 0) {
        const bandStatic = ((rngState >>> 12) & 0x3f) - 32;
        r = r * imageSurvival + (termRgb[0] + bandStatic * tear) * terminalMix;
        g = g * imageSurvival + (termRgb[1] + bandStatic * tear) * terminalMix;
        b = b * imageSurvival + (termRgb[2] + bandStatic * tear) * terminalMix;
      }

      rngState = nextUint32(rngState);
      const triNoise = ((rngState >>> 16) / 65535 + (rngState & 0xffff) / 65535 - 1);
      const grain = triNoise * grainAmp;

      const outOff = (y * width + x) * 4;
      output[outOff] = r + grain;
      output[outOff + 1] = g + grain;
      output[outOff + 2] = b + grain;
      output[outOff + 3] = sourcePixels[outOff + 3];
    }
  }
}

/**
 * フィルムのピクセル単位エフェクト（常時トイカメラ補正＋シード別4アーキタイプ崩壊）を適用する純粋関数。
 * 元配列 `sourcePixels` は一切変更せず、新しい `Uint8ClampedArray` を返す。
 *
 * @param sourcePixels 未加工の RGBA ピクセル配列
 * @param width 画像の幅（px）
 * @param height 画像の高さ（px）
 * @param options 描画オプション（`decay`, `seed`）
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

  const output = new Uint8ClampedArray(sourcePixels.length);
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const pixelCount = Math.min(Math.floor(sourcePixels.length / 4), safeWidth * safeHeight);
  const decay = clampDecay(options.decay);

  const base = buildBaseToyCameraBuffer(sourcePixels, pixelCount);

  if (decay === 0) {
    for (let i = 0; i < pixelCount; i += 1) {
      const bOff = i * 3;
      const outOff = i * 4;
      output[outOff] = base[bOff];
      output[outOff + 1] = base[bOff + 1];
      output[outOff + 2] = base[bOff + 2];
      output[outOff + 3] = sourcePixels[outOff + 3];
    }
  } else {
    const profile = buildFilmDecayProfile(options.seed);
    switch (profile.archetype) {
      case 'burn-erosion':
        applyBurnErosion(base, sourcePixels, output, safeWidth, safeHeight, decay, options.seed, profile);
        break;
      case 'gravity-melt':
        applyGravityMelt(base, sourcePixels, output, safeWidth, safeHeight, decay, options.seed, profile);
        break;
      case 'memory-ghost':
        applyMemoryGhost(base, sourcePixels, output, safeWidth, safeHeight, decay, options.seed, profile);
        break;
      case 'film-slip':
        applyFilmSlip(base, sourcePixels, output, safeWidth, safeHeight, decay, options.seed, profile);
        break;
    }
  }

  // 端数バイトがある場合に備え残余データも非破壊コピーする
  for (let i = pixelCount * 4; i < sourcePixels.length; i += 1) {
    output[i] = sourcePixels[i];
  }

  return output;
}

/**
 * 対角線基準で周辺減光（片ボケ偏り付き）を描画する。
 */
function drawVignette(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  profile: FilmDecayProfile,
): void {
  const centerX = width * (0.5 + profile.vignetteOffsetX * (0.35 + decay * 0.65));
  const centerY = height * (0.5 + profile.vignetteOffsetY * (0.35 + decay * 0.65));
  const diagonal = Math.hypot(width, height);
  const innerRadius = diagonal * (0.25 - decay * 0.05);
  const outerRadius = diagonal * (0.64 - decay * 0.07);

  const midAlpha = (0.08 + decay * 0.1).toFixed(3);
  const edgeAlpha = (0.38 + decay * 0.28).toFixed(3);

  const gradient = context.createRadialGradient(
    centerX,
    centerY,
    Math.max(1, innerRadius),
    centerX,
    centerY,
    Math.max(2, outerRadius),
  );
  gradient.addColorStop(0, 'rgba(10, 6, 4, 0)');
  gradient.addColorStop(0.55, `rgba(12, 8, 5, ${midAlpha})`);
  gradient.addColorStop(1, `rgba(6, 3, 2, ${edgeAlpha})`);

  context.save();
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  context.restore();
}

/**
 * シードとアーキタイプに応じた光漏れ・ダストのオーバーレイを決定的に生成する。
 */
function buildOverlaySpecs(
  seed: number,
  profile: FilmDecayProfile,
): {
  lightLeaks: LightLeakSpec[];
  dusts: DustSpec[];
} {
  const prng = createPrng((seed ^ 0xa5a55a5a) >>> 0);

  const minLeaks = profile.archetype === 'film-slip' ? 2 : 0;
  const maxLeaks = profile.archetype === 'memory-ghost' ? 2 : 4;
  const leakCount = minLeaks + Math.floor(prng() * (maxLeaks - minLeaks + 1));

  const lightLeaks: LightLeakSpec[] = [];
  for (let i = 0; i < leakCount; i += 1) {
    const paletteIndex = Math.floor(prng() * LIGHT_LEAK_PALETTE.length) % LIGHT_LEAK_PALETTE.length;
    lightLeaks.push({
      edge: Math.floor(prng() * 4) % 4,
      alongRatio: 0.08 + prng() * 0.84,
      radiusRatio: 0.22 + prng() * 0.34,
      squash: 0.45 + prng() * 0.6,
      angle: (prng() - 0.5) * 1.3,
      rgb: LIGHT_LEAK_PALETTE[paletteIndex],
      threshold: Math.pow(prng(), 0.9) * 0.55,
      maxAlpha: profile.archetype === 'burn-erosion' ? 0.26 + prng() * 0.25 : 0.36 + prng() * 0.38,
    });
  }

  const dustCount = profile.archetype === 'burn-erosion' ? 28 : 16;
  const dusts: DustSpec[] = [];
  for (let i = 0; i < dustCount; i += 1) {
    dusts.push({
      xRatio: prng(),
      yRatio: prng(),
      radius: 0.6 + prng() * 1.9,
      angle: prng() * Math.PI,
      stretch: 0.45 + prng() * 0.9,
      isBright: profile.archetype === 'burn-erosion' ? prng() > 0.25 : prng() > 0.45,
      threshold: Math.pow(prng(), 1.1) * 0.85,
    });
  }

  return { lightLeaks, dusts };
}

/**
 * フィルム端からの光漏れ（ライトリーク）をスクリーン合成で描画する。
 */
function drawLightLeaks(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  lightLeaks: ReadonlyArray<LightLeakSpec>,
): void {
  const diagonal = Math.hypot(width, height);

  context.save();
  context.globalCompositeOperation = 'screen';

  for (const leak of lightLeaks) {
    if (decay <= leak.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - leak.threshold) / (1 - leak.threshold));
    const alpha = Math.min(0.88, progress * leak.maxAlpha);

    let originX: number;
    let originY: number;
    if (leak.edge === 0) {
      originX = 0;
      originY = height * leak.alongRatio;
    } else if (leak.edge === 1) {
      originX = width;
      originY = height * leak.alongRatio;
    } else if (leak.edge === 2) {
      originX = width * leak.alongRatio;
      originY = 0;
    } else {
      originX = width * leak.alongRatio;
      originY = height;
    }

    const baseRadius = diagonal * leak.radiusRatio * (0.65 + 0.35 * progress);
    const [r, g, b] = leak.rgb;

    context.save();
    context.translate(originX, originY);
    context.rotate(leak.angle);
    context.scale(1, leak.squash);

    const gradient = context.createRadialGradient(0, 0, 0, 0, 0, baseRadius);
    gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`);
    gradient.addColorStop(0.45, `rgba(${r}, ${Math.max(0, g - 25)}, ${b}, ${(alpha * 0.52).toFixed(3)})`);
    gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

    context.fillStyle = gradient;
    context.beginPath();
    context.arc(0, 0, baseRadius, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }

  context.restore();
}

/**
 * `film-slip` 専用：画面端からズレ込んでくる 35mm フィルムコマ境界バー＋パーフォレーション穴を描画する。
 */
function drawFilmFrameSlipOverlay(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  profile: FilmDecayProfile,
): void {
  if (decay < 0.22) {
    return;
  }

  const progress = Math.min(1, (decay - 0.22) / 0.78);
  const alpha = Math.min(0.95, 0.35 + progress * 0.6);
  const diagonal = Math.hypot(width, height);
  const barThickness = Math.max(12, Math.round(diagonal * (0.025 + progress * 0.085)));

  context.save();
  context.fillStyle = `rgba(10, 10, 12, ${alpha.toFixed(3)})`;

  const isHorizontal = profile.slipDirection < 2;
  if (isHorizontal) {
    const barX = profile.slipDirection === 0 ? 0 : width - barThickness;
    context.fillRect(barX, 0, barThickness, height);

    // 35mm パーフォレーション穴（フィルム外枠の切り欠き）
    const holeW = Math.max(4, Math.round(barThickness * 0.42));
    const holeH = Math.max(6, Math.round(holeW * 1.45));
    const holeStep = holeH * 2.1;
    const holeX = barX + (barThickness - holeW) * 0.5;
    context.fillStyle = `rgba(218, 178, 132, ${(alpha * 0.55).toFixed(3)})`;
    for (let y = holeH * 0.5; y < height - holeH; y += holeStep) {
      context.fillRect(holeX, y, holeW, holeH);
    }

    // コマ番号印字風テキスト
    if (barThickness >= 20) {
      context.save();
      context.fillStyle = `rgba(232, 138, 52, ${(alpha * 0.72).toFixed(3)})`;
      context.font = `bold ${Math.max(9, Math.round(barThickness * 0.28))}px monospace`;
      context.translate(barX + barThickness * 0.78, height * 0.5);
      context.rotate(-Math.PI / 2);
      context.fillText('36A  FILM0001', 0, 0);
      context.restore();
    }
  } else {
    const barY = profile.slipDirection === 2 ? 0 : height - barThickness;
    context.fillRect(0, barY, width, barThickness);

    const holeH = Math.max(4, Math.round(barThickness * 0.42));
    const holeW = Math.max(6, Math.round(holeH * 1.45));
    const holeStep = holeW * 2.1;
    const holeY = barY + (barThickness - holeH) * 0.5;
    context.fillStyle = `rgba(218, 178, 132, ${(alpha * 0.55).toFixed(3)})`;
    for (let x = holeW * 0.5; x < width - holeW; x += holeStep) {
      context.fillRect(x, holeY, holeW, holeH);
    }
  }

  context.restore();
}

/**
 * 微細ダスト・灰粒を描画する。
 */
function drawDusts(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  dusts: ReadonlyArray<DustSpec>,
): void {
  context.save();
  for (const dust of dusts) {
    if (decay <= dust.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - dust.threshold) / (1 - dust.threshold));
    const alpha = (0.14 + 0.38 * progress).toFixed(3);

    context.fillStyle = dust.isBright
      ? `rgba(255, 240, 210, ${alpha})`
      : `rgba(20, 14, 10, ${alpha})`;

    context.save();
    context.translate(dust.xRatio * width, dust.yRatio * height);
    context.rotate(dust.angle);
    context.scale(1, dust.stretch);
    context.beginPath();
    context.arc(0, 0, dust.radius, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }
  context.restore();
}

/**
 * 終盤の滲み・溶解を再現するため、一時縮小→元サイズ補間拡大したピクセル配列を返す。
 */
function createBlurredSourcePixelsIfNeeded(
  decoded: DecodedFilmImage,
  decay: number,
  profile: FilmDecayProfile,
): Uint8ClampedArray {
  if (decay <= profile.blurStartDecay || typeof document === 'undefined') {
    return decoded.imageData.data;
  }

  const blurProgress = clampRange(
    (decay - profile.blurStartDecay) / (1 - profile.blurStartDecay),
    0,
    1,
  );
  const scale = Math.max(0.05, 1 - Math.pow(blurProgress, 1.35) * 0.94);
  const smallWidth = Math.max(2, Math.round(decoded.width * scale));
  const smallHeight = Math.max(2, Math.round(decoded.height * scale));

  if (smallWidth >= decoded.width && smallHeight >= decoded.height) {
    return decoded.imageData.data;
  }

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = decoded.width;
  srcCanvas.height = decoded.height;
  const srcCtx = srcCanvas.getContext('2d');

  const smallCanvas = document.createElement('canvas');
  smallCanvas.width = smallWidth;
  smallCanvas.height = smallHeight;
  const smallCtx = smallCanvas.getContext('2d');

  if (!srcCtx || !smallCtx) {
    return decoded.imageData.data;
  }

  srcCtx.putImageData(decoded.imageData, 0, 0);

  smallCtx.imageSmoothingEnabled = true;
  smallCtx.imageSmoothingQuality = 'high';
  smallCtx.drawImage(srcCanvas, 0, 0, smallWidth, smallHeight);

  srcCtx.clearRect(0, 0, decoded.width, decoded.height);
  srcCtx.imageSmoothingEnabled = true;
  srcCtx.imageSmoothingQuality = 'high';
  srcCtx.drawImage(smallCanvas, 0, 0, decoded.width, decoded.height);

  return srcCtx.getImageData(0, 0, decoded.width, decoded.height).data;
}

/**
 * キャッシュされた未加工 `ImageData` を基準に、アーキタイプ別の崩壊エフェクト・周辺減光・
 * 光漏れ・コマ境界バー・灰ダストを合成して Canvas へ描画する。
 *
 * @param canvas 描画先 HTMLCanvasElement
 * @param decoded デコード済みの未加工画像データ
 * @param options 劣化度とシード値を含む描画オプション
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
  const profile = buildFilmDecayProfile(options.seed);
  const sourcePixels = createBlurredSourcePixelsIfNeeded(decoded, decay, profile);

  const processedPixels = applyFilmPixelEffects(
    sourcePixels,
    decoded.width,
    decoded.height,
    { decay, seed: options.seed },
  );

  const outputImageData = context.createImageData(decoded.width, decoded.height);
  outputImageData.data.set(processedPixels);
  context.putImageData(outputImageData, 0, 0);

  // 常時適用: 対角線基準の周辺減光
  drawVignette(context, decoded.width, decoded.height, decay, profile);

  if (decay > 0) {
    const { lightLeaks, dusts } = buildOverlaySpecs(options.seed, profile);
    drawLightLeaks(context, decoded.width, decoded.height, decay, lightLeaks);
    if (profile.archetype === 'film-slip') {
      drawFilmFrameSlipOverlay(context, decoded.width, decoded.height, decay, profile);
    }
    drawDusts(context, decoded.width, decoded.height, decay, dusts);
  }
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
