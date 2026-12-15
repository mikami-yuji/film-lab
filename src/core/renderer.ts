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
  /** フィルム粒子・色転び・光漏れ・傷の決定性シード */
  seed: number;
}

/** シードから選ばれる劣化スタイル ID */
export type FilmDecayStyleId =
  | 'amber-sunburn'
  | 'magenta-fade'
  | 'cyan-moss'
  | 'washed-haze'
  | 'rough-grain';

/** 寿命（decay = 1.0）到達時の終末消滅モード */
export type FilmTerminalMode =
  | 'whiteout'
  | 'blackout'
  | 'crimson-burn'
  | 'emulsion-collapse';

/** シード値から決定的に生成されるフィルム個体別の劣化プロファイル */
export interface FilmDecayProfile {
  /** 劣化スタイル ID */
  styleId: FilmDecayStyleId;
  /** 劣化スタイルの日本語ラベル */
  styleLabel: string;
  /** 終末消滅モード ID */
  terminalMode: FilmTerminalMode;
  /** 終末消滅モードの日本語ラベル */
  terminalLabel: string;
  /** 寿命到達時に全体を飲み込む終末ベースカラー RGB */
  terminalRgb: readonly [number, number, number];
  /** 最大彩度低下率（0.35〜0.78） */
  desaturateRate: number;
  /** 最大黒浮き量（22〜56） */
  blackLiftMax: number;
  /** 最大白沈み量（14〜42） */
  whiteDropMax: number;
  /** カラーシフト R */
  tintR: number;
  /** カラーシフト G */
  tintG: number;
  /** カラーシフト B */
  tintB: number;
  /** 最大粒子ノイズ振幅（28〜68） */
  grainAmplitudeMax: number;
  /** カラーノイズ混入率（0.05〜0.55） */
  colorNoiseMix: number;
  /** 周辺減光中心の横ズレ比（-0.12〜+0.12） */
  vignetteOffsetX: number;
  /** 周辺減光中心の縦ズレ比（-0.12〜+0.12） */
  vignetteOffsetY: number;
  /** 像の滲み・溶解が始まる decay しきい値（0.45〜0.62） */
  blurStartDecay: number;
  /** 空間ムラ用位相 X */
  mottlingPhaseX: number;
  /** 空間ムラ用位相 Y */
  mottlingPhaseY: number;
  /** 空間ムラ用周波数 X */
  mottlingFreqX: number;
  /** 空間ムラ用周波数 Y */
  mottlingFreqY: number;
}

/** 劣化スタイル定義 */
interface StylePreset {
  id: FilmDecayStyleId;
  label: string;
  baseTint: readonly [number, number, number];
  desaturateBias: number;
  blackLiftBias: number;
  grainBias: number;
}

/** 終末モード定義 */
interface TerminalPreset {
  mode: FilmTerminalMode;
  label: string;
  rgb: readonly [number, number, number];
}

/** 光漏れレイヤーの事前計算パラメータ */
interface LightLeakSpec {
  /** 発生端（0: 左, 1: 右, 2: 上, 3: 下） */
  edge: number;
  /** 辺上の相対位置（0.0〜1.0） */
  alongRatio: number;
  /** 楕円の長径（対角線比） */
  radiusRatio: number;
  /** 扁平率 */
  squash: number;
  /** 傾き角度（rad） */
  angle: number;
  /** 発色 RGB */
  rgb: readonly [number, number, number];
  /** 出現開始しきい値 */
  threshold: number;
  /** 最大不透明度 */
  maxAlpha: number;
}

/** フィルム傷の形状種別 */
type ScratchKind = 'curved' | 'diagonal' | 'dashed';

/** フィルム傷の事前計算パラメータ */
interface ScratchSpec {
  /** 傷の形状 */
  kind: ScratchKind;
  /** 開始水平位置（0.0〜1.0） */
  x1Ratio: number;
  /** 開始垂直位置（0.0〜1.0） */
  y1Ratio: number;
  /** 終了水平位置（0.0〜1.0） */
  x2Ratio: number;
  /** 終了垂直位置（0.0〜1.0） */
  y2Ratio: number;
  /** ベジェ制御点水平位置（0.0〜1.0） */
  cxRatio: number;
  /** ベジェ制御点垂直位置（0.0〜1.0） */
  cyRatio: number;
  /** 破線セグメント長 */
  dashLength: number;
  /** 破線ギャップ長 */
  dashGap: number;
  /** 線幅（px） */
  lineWidth: number;
  /** 白傷（乳剤剥がれ）か暗傷か */
  isBright: boolean;
  /** 出現しきい値（0.0〜0.9） */
  threshold: number;
}

/** 有機的シミ／カビ・薬品ムラの事前計算パラメータ */
interface StainSpec {
  /** 中心水平位置（0.0〜1.0） */
  xRatio: number;
  /** 中心垂直位置（0.0〜1.0） */
  yRatio: number;
  /** 基準半径（対角線比） */
  radiusRatio: number;
  /** 扁平率 */
  squash: number;
  /** 回転角（rad） */
  angle: number;
  /** シミ色 RGB */
  rgb: readonly [number, number, number];
  /** 最大不透明度 */
  maxAlpha: number;
  /** 合成モード */
  composite: 'multiply' | 'source-over';
  /** 出現しきい値 */
  threshold: number;
}

/** エッジ焼け（端からの侵食）の事前計算パラメータ */
interface EdgeBurnSpec {
  /** 辺（0: 左, 1: 右, 2: 上, 3: 下） */
  edge: number;
  /** 侵食幅比（0.08〜0.28） */
  depthRatio: number;
  /** 焼き色 RGB */
  rgb: readonly [number, number, number];
  /** 最大不透明度 */
  maxAlpha: number;
  /** 合成モード */
  composite: 'screen' | 'multiply';
  /** 出現しきい値 */
  threshold: number;
}

/** 微細ダストの事前計算パラメータ */
interface DustSpec {
  /** 水平位置（0.0〜1.0） */
  xRatio: number;
  /** 垂直位置（0.0〜1.0） */
  yRatio: number;
  /** 半径（px） */
  radius: number;
  /** 回転角（rad） */
  angle: number;
  /** 扁平率 */
  stretch: number;
  /** 明点か暗点か */
  isBright: boolean;
  /** 出現しきい値（0.0〜0.92） */
  threshold: number;
}

const STYLE_PRESETS: ReadonlyArray<StylePreset> = [
  {
    id: 'amber-sunburn',
    label: '日焼けアンバー',
    baseTint: [18, 9, -24],
    desaturateBias: 0,
    blackLiftBias: 2,
    grainBias: 0,
  },
  {
    id: 'magenta-fade',
    label: 'マゼンタ退色',
    baseTint: [22, -14, 10],
    desaturateBias: 0.04,
    blackLiftBias: 4,
    grainBias: 2,
  },
  {
    id: 'cyan-moss',
    label: '湿気シアン',
    baseTint: [-16, 11, 14],
    desaturateBias: 0.05,
    blackLiftBias: 3,
    grainBias: 3,
  },
  {
    id: 'washed-haze',
    label: '白霞パステル',
    baseTint: [10, 8, -4],
    desaturateBias: 0.14,
    blackLiftBias: 12,
    grainBias: -4,
  },
  {
    id: 'rough-grain',
    label: '粗粒子ノスタルジー',
    baseTint: [12, 6, -12],
    desaturateBias: 0.16,
    blackLiftBias: 5,
    grainBias: 16,
  },
];

const TERMINAL_PRESETS: ReadonlyArray<TerminalPreset> = [
  {
    mode: 'whiteout',
    label: '白感光消滅',
    rgb: [244, 236, 220],
  },
  {
    mode: 'blackout',
    label: '黒焼損消滅',
    rgb: [14, 11, 9],
  },
  {
    mode: 'crimson-burn',
    label: '紅感光消滅',
    rgb: [218, 74, 34],
  },
  {
    mode: 'emulsion-collapse',
    label: '乳剤崩壊',
    rgb: [118, 108, 88],
  },
];

/** 拡張された光漏れカラーパレット（アンバー／オレンジ／レッド／マゼンタ／ゴールド／バイオレット） */
const LIGHT_LEAK_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [255, 138, 42],
  [255, 92, 32],
  [245, 58, 28],
  [255, 84, 148],
  [255, 188, 76],
  [188, 110, 232],
];

/** 有機的シミ・カビカラーパレット（暗褐色／青緑カビ／白濁／赤茶） */
const STAIN_PALETTE: ReadonlyArray<{
  rgb: readonly [number, number, number];
  composite: 'multiply' | 'source-over';
}> = [
  { rgb: [82, 54, 32], composite: 'multiply' },
  { rgb: [46, 86, 74], composite: 'multiply' },
  { rgb: [232, 224, 206], composite: 'source-over' },
  { rgb: [126, 48, 34], composite: 'multiply' },
];

/**
 * 劣化係数を 0.0〜1.0 に安全にクランプする。
 *
 * @param decay 入力劣化値
 * @returns 0.0〜1.0 に正規化された値
 */
function clampDecay(decay: number): number {
  if (!Number.isFinite(decay)) {
    return 0;
  }
  return Math.min(1, Math.max(0, decay));
}

/**
 * 数値を指定された最小値〜最大値へクランプする。
 */
function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * シード値からそのフィルム固有の劣化プロファイルを決定的に構築する。
 * 同じシードからは常に同じプロファイルが返り、異なるシードでは色転び・粒子・終末挙動が変化する。
 *
 * @param seed 32bit シード値
 * @returns フィルム個体別の劣化プロファイル
 */
export function buildFilmDecayProfile(seed: number): FilmDecayProfile {
  const prng = createPrng(seed);

  const styleIndex = Math.floor(prng() * STYLE_PRESETS.length) % STYLE_PRESETS.length;
  const terminalIndex = Math.floor(prng() * TERMINAL_PRESETS.length) % TERMINAL_PRESETS.length;

  const style = STYLE_PRESETS[styleIndex];
  const terminal = TERMINAL_PRESETS[terminalIndex];

  const desaturateRate = clampRange(
    0.36 + style.desaturateBias + prng() * 0.28,
    0.35,
    0.78,
  );
  const blackLiftMax = clampRange(
    22 + style.blackLiftBias + prng() * 22,
    22,
    56,
  );
  const whiteDropMax = clampRange(14 + prng() * 28, 14, 42);

  const tintR = style.baseTint[0] + (prng() - 0.5) * 14;
  const tintG = style.baseTint[1] + (prng() - 0.5) * 12;
  const tintB = style.baseTint[2] + (prng() - 0.5) * 14;

  const grainAmplitudeMax = clampRange(
    28 + style.grainBias + prng() * 26,
    28,
    68,
  );
  const colorNoiseMix = clampRange(0.05 + prng() * 0.5, 0.05, 0.55);

  const vignetteOffsetX = (prng() - 0.5) * 0.24;
  const vignetteOffsetY = (prng() - 0.5) * 0.24;
  const blurStartDecay = 0.45 + prng() * 0.17;

  const mottlingPhaseX = prng() * Math.PI * 2;
  const mottlingPhaseY = prng() * Math.PI * 2;
  const mottlingFreqX = 2.0 + prng() * 2.2;
  const mottlingFreqY = 2.0 + prng() * 2.2;

  return {
    styleId: style.id,
    styleLabel: style.label,
    terminalMode: terminal.mode,
    terminalLabel: terminal.label,
    terminalRgb: terminal.rgb,
    desaturateRate,
    blackLiftMax,
    whiteDropMax,
    tintR,
    tintG,
    tintB,
    grainAmplitudeMax,
    colorNoiseMix,
    vignetteOffsetX,
    vignetteOffsetY,
    blurStartDecay,
    mottlingPhaseX,
    mottlingPhaseY,
    mottlingFreqX,
    mottlingFreqY,
  };
}

/**
 * シード値に対応するフィルム劣化傾向の日本語ラベルを返す。
 *
 * @param seed 32bit シード値
 * @returns 「劣化スタイル / 終末モード」形式のラベル
 */
export function describeFilmDecayProfile(seed: number): string {
  const profile = buildFilmDecayProfile(seed);
  return `${profile.styleLabel} / ${profile.terminalLabel}`;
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

  // サブ配列ビューや外部変更の影響を受けない独立したバッファへ複製してから Blob 化する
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
    // 必ず ImageBitmap を解放し、連続プレビュー時のメモリリークを防止する
    bitmap.close();
  }
}

/**
 * フィルムのピクセル単位エフェクト（トイカメラ補正＋個体別経年劣化＋終末崩壊＋粒子）を適用する純粋関数。
 * 元配列 `sourcePixels` は一切変更せず、新しい `Uint8ClampedArray` を返す。
 *
 * アルゴリズム構成:
 * 1. 常時適用（トイカメラ基礎トーン）:
 *    - 中心値 128 を基準に軽いコントラスト強調（1.08倍）＋軽い暖色シフトを付与。
 * 2. 経年劣化（`decay` > 0、シード固有の `FilmDecayProfile` を使用）:
 *    - 色褪せ（彩度低下）・黒浮き・白沈み・スタイル別カラーシフト（黄変／マゼンタ／シアン等）。
 *    - 終末崩壊カーブ（`decay > 0.65` で急激に進行）:
 *      `collapseProgress = ((decay - 0.65) / 0.35)^1.55` に応じて元画像の残存率を最大 1.5% まで減衰させ、
 *      低周波の空間ムラ（シード由来の位相 `sin/cos`）を伴いながら終末ベースカラーへ飲み込まれる。
 *      `decay = 1.0`（寿命到達）では被写体が判別不能なレベルまで完全に崩壊する。
 *    - フィルム粒子ノイズ: 32bit 安全 LCG（`nextUint32`）で輝度ノイズ＋カラーノイズ混入を生成。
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

  // 常時適用するトイカメラ風の軽いコントラストと暖色シフト定数
  const baseContrast = 1.08;
  const baseWarmR = 5;
  const baseWarmG = 2;
  const baseWarmB = -5;

  const profile = buildFilmDecayProfile(options.seed);
  const desaturateAmount = decay * profile.desaturateRate;
  const blackLift = decay * profile.blackLiftMax;
  const whiteDrop = decay * profile.whiteDropMax;
  const rangeScale = Math.max(0.1, (255 - blackLift - whiteDrop) / 255);

  const tintR = decay * profile.tintR;
  const tintG = decay * profile.tintG;
  const tintB = decay * profile.tintB;

  // 終盤（decay > 0.65）から寿命限界（decay = 1.0）に向けて像が完全に崩れていくカーブ
  const collapseProgress = decay <= 0.65 ? 0 : Math.pow((decay - 0.65) / 0.35, 1.55);
  const imageSurvival = 1 - collapseProgress * 0.985;
  const terminalMix = 1 - imageSurvival;
  const [termR, termG, termB] = profile.terminalRgb;

  // 終末崩壊中は粒子・荒れも強く残し、生きたフィルムの残骸感を演出する
  const grainAmplitude = decay * profile.grainAmplitudeMax * (1 + collapseProgress * 0.55);
  const colorNoiseMix = profile.colorNoiseMix;
  const mottlingAmp = collapseProgress * 12;

  let rngState = options.seed >>> 0;

  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;

    // 1. 常時適用: トイカメラ風コントラスト補正＋暖色シフト
    let r = (sourcePixels[offset] - 128) * baseContrast + 128 + baseWarmR;
    let g = (sourcePixels[offset + 1] - 128) * baseContrast + 128 + baseWarmG;
    let b = (sourcePixels[offset + 2] - 128) * baseContrast + 128 + baseWarmB;

    r = r < 0 ? 0 : r > 255 ? 255 : r;
    g = g < 0 ? 0 : g > 255 ? 255 : g;
    b = b < 0 ? 0 : b > 255 ? 255 : b;

    // 同一シードで決まった粒子パターンを保つため、LCG は毎ピクセル決定的に進行させる
    rngState = nextUint32(rngState);

    if (decay > 0) {
      // 2a. 彩度低下（輝度成分への線形補間）
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      r = r + (luma - r) * desaturateAmount;
      g = g + (luma - g) * desaturateAmount;
      b = b + (luma - b) * desaturateAmount;

      // 2b. 黒浮き・白沈み（階調レンジの圧縮）
      r = blackLift + r * rangeScale;
      g = blackLift + g * rangeScale;
      b = blackLift + b * rangeScale;

      // 2c. 個体別カラーシフト（黄変／マゼンタ／シアン等）
      r += tintR;
      g += tintG;
      b += tintB;

      // 2d. 終末崩壊ブレンド＋アナログ空間ムラ（decay = 1.0 で元画像は 1.5% 以下まで消失）
      if (collapseProgress > 0) {
        const px = i % safeWidth;
        const py = Math.floor(i / safeWidth);
        const nx = px / safeWidth;
        const ny = py / safeHeight;
        const mottleWave =
          Math.sin(nx * Math.PI * profile.mottlingFreqX + profile.mottlingPhaseX) *
          Math.cos(ny * Math.PI * profile.mottlingFreqY + profile.mottlingPhaseY);
        const mottleOffset = mottleWave * mottlingAmp;

        r = r * imageSurvival + (termR + mottleOffset) * terminalMix;
        g = g * imageSurvival + (termG + mottleOffset * 0.85) * terminalMix;
        b = b * imageSurvival + (termB + mottleOffset * 0.7) * terminalMix;
      }

      // 2e. フィルム粒子ノイズ（輝度三角分布＋チャンネル別カラーノイズ揺らぎ）
      const upperNorm = (rngState >>> 16) / 65535;
      const lowerNorm = (rngState & 0xffff) / 65535;
      const baseGrain = (upperNorm + lowerNorm - 1) * grainAmplitude;

      const chromaR = (((rngState >>> 8) & 0xff) / 127.5 - 1) * grainAmplitude;
      const chromaG = (((rngState >>> 4) & 0xff) / 127.5 - 1) * grainAmplitude;
      const chromaB = ((rngState & 0xff) / 127.5 - 1) * grainAmplitude;

      const lumaWeight = 1 - colorNoiseMix;
      r += baseGrain * lumaWeight + chromaR * colorNoiseMix;
      g += baseGrain * lumaWeight + chromaG * colorNoiseMix;
      b += baseGrain * lumaWeight + chromaB * colorNoiseMix;
    }

    output[offset] = r;
    output[offset + 1] = g;
    output[offset + 2] = b;
    // アルファチャンネルは元の値をそのまま保持する
    output[offset + 3] = sourcePixels[offset + 3];
  }

  // 端数バイトがある場合に備え残余データも非破壊コピーする
  for (let i = pixelCount * 4; i < sourcePixels.length; i += 1) {
    output[i] = sourcePixels[i];
  }

  return output;
}

/**
 * シード値と劣化プロファイルから、光漏れ・不定形傷・有機的シミ・エッジ焼け・ダストの幾何配置を決定的に生成する。
 * 個数や出現しきい値自体をシードからランダム化するため、フィルムごとに全く異なる劣化ストーリーが進行する。
 *
 * @param seed 32bit シード値
 * @param profile 事前生成されたフィルムプロファイル
 * @returns オーバーレイ描画パラメータ群
 */
function buildOverlaySpecs(
  seed: number,
  profile: FilmDecayProfile,
): {
  lightLeaks: LightLeakSpec[];
  scratches: ScratchSpec[];
  stains: StainSpec[];
  edgeBurns: EdgeBurnSpec[];
  dusts: DustSpec[];
} {
  // ピクセルエフェクト等と独立した乱数シーケンスにするためシードを軽く撹拌する
  const prng = createPrng((seed ^ 0xa5a55a5a) >>> 0);

  // 1. 光漏れ（0〜4個、紅感光/白感光終末時は最低2個）
  const minLeaks =
    profile.terminalMode === 'crimson-burn' || profile.terminalMode === 'whiteout' ? 2 : 0;
  const leakCount = minLeaks + Math.floor(prng() * (5 - minLeaks));
  const lightLeaks: LightLeakSpec[] = [];
  for (let i = 0; i < leakCount; i += 1) {
    const paletteIndex = Math.floor(prng() * LIGHT_LEAK_PALETTE.length) % LIGHT_LEAK_PALETTE.length;
    lightLeaks.push({
      edge: Math.floor(prng() * 4) % 4,
      alongRatio: 0.08 + prng() * 0.84,
      radiusRatio: 0.25 + prng() * 0.36,
      squash: 0.45 + prng() * 0.65,
      angle: (prng() - 0.5) * 1.4,
      rgb: LIGHT_LEAK_PALETTE[paletteIndex],
      threshold: Math.pow(prng(), 0.85) * 0.65,
      maxAlpha: 0.36 + prng() * 0.42,
    });
  }

  // 2. フィルム傷（0〜9本、曲線・斜め・途切れ傷をランダム配置）
  const scratchCount = Math.floor(prng() * 10);
  const scratches: ScratchSpec[] = [];
  const scratchKinds: ReadonlyArray<ScratchKind> = ['curved', 'diagonal', 'dashed'];
  for (let i = 0; i < scratchCount; i += 1) {
    const kind = scratchKinds[Math.floor(prng() * scratchKinds.length) % scratchKinds.length];
    const x1Ratio = 0.03 + prng() * 0.94;
    const y1Ratio = prng() * 0.85;
    const dx = (prng() - 0.5) * (kind === 'diagonal' ? 0.52 : 0.22);
    const dy = (0.12 + prng() * 0.55) * (prng() > 0.2 ? 1 : -0.6);
    const x2Ratio = clampRange(x1Ratio + dx, 0.02, 0.98);
    const y2Ratio = clampRange(y1Ratio + dy, 0.02, 0.98);
    const midX = (x1Ratio + x2Ratio) * 0.5;
    const midY = (y1Ratio + y2Ratio) * 0.5;
    scratches.push({
      kind,
      x1Ratio,
      y1Ratio,
      x2Ratio,
      y2Ratio,
      cxRatio: clampRange(midX + (prng() - 0.5) * 0.18, 0.01, 0.99),
      cyRatio: clampRange(midY + (prng() - 0.5) * 0.14, 0.01, 0.99),
      dashLength: 4 + prng() * 14,
      dashGap: 3 + prng() * 10,
      lineWidth: 0.6 + prng() * 1.3,
      isBright: prng() > 0.38,
      threshold: Math.pow(prng(), 1.15) * 0.84,
    });
  }

  // 3. 有機的シミ・カビ・薬品ムラ（4〜14個、湿気シアン時はやや多め）
  const baseStainMin = profile.styleId === 'cyan-moss' ? 7 : 4;
  const stainCount = baseStainMin + Math.floor(prng() * (15 - baseStainMin));
  const stains: StainSpec[] = [];
  for (let i = 0; i < stainCount; i += 1) {
    const paletteItem = STAIN_PALETTE[Math.floor(prng() * STAIN_PALETTE.length) % STAIN_PALETTE.length];
    stains.push({
      xRatio: 0.05 + prng() * 0.9,
      yRatio: 0.05 + prng() * 0.9,
      radiusRatio: 0.06 + prng() * 0.19,
      squash: 0.5 + prng() * 0.7,
      angle: prng() * Math.PI,
      rgb: paletteItem.rgb,
      maxAlpha: 0.18 + prng() * 0.32,
      composite: paletteItem.composite,
      threshold: 0.1 + prng() * 0.72,
    });
  }

  // 4. エッジ焼け（0〜3辺）
  const edgeBurnCount = Math.floor(prng() * 4);
  const edgeBurns: EdgeBurnSpec[] = [];
  for (let i = 0; i < edgeBurnCount; i += 1) {
    const isLightBurn = prng() > 0.45;
    edgeBurns.push({
      edge: Math.floor(prng() * 4) % 4,
      depthRatio: 0.09 + prng() * 0.22,
      rgb: isLightBurn ? [246, 178, 92] : [26, 16, 12],
      maxAlpha: isLightBurn ? 0.35 + prng() * 0.35 : 0.42 + prng() * 0.35,
      composite: isLightBurn ? 'screen' : 'multiply',
      threshold: 0.18 + prng() * 0.55,
    });
  }

  // 5. 微細ダスト（12〜36個）
  const dustCount = 12 + Math.floor(prng() * 25);
  const dusts: DustSpec[] = [];
  for (let i = 0; i < dustCount; i += 1) {
    dusts.push({
      xRatio: prng(),
      yRatio: prng(),
      radius: 0.6 + prng() * 2.1,
      angle: prng() * Math.PI,
      stretch: 0.45 + prng() * 0.95,
      isBright: prng() > 0.45,
      threshold: Math.pow(prng(), 1.1) * 0.88,
    });
  }

  return { lightLeaks, scratches, stains, edgeBurns, dusts };
}

/**
 * 縦長・横長・正方形のいずれでも対角線基準で周辺減光（片ボケ偏り付き）を描画する。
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
  const innerRadius = diagonal * (0.24 - decay * 0.06);
  const outerRadius = diagonal * (0.62 - decay * 0.08);

  const midAlpha = (0.08 + decay * 0.12).toFixed(3);
  const edgeAlpha = (0.38 + decay * 0.34).toFixed(3);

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
 * 有機的なシミ・カビ・薬品ムラを描画する。
 */
function drawStains(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  stains: ReadonlyArray<StainSpec>,
): void {
  const diagonal = Math.hypot(width, height);

  for (const stain of stains) {
    if (decay <= stain.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - stain.threshold) / (1 - stain.threshold));
    const alpha = progress * stain.maxAlpha * (0.7 + decay * 0.5);
    const radius = diagonal * stain.radiusRatio * (0.65 + progress * 0.55);
    const [r, g, b] = stain.rgb;

    context.save();
    context.globalCompositeOperation = stain.composite;
    context.translate(width * stain.xRatio, height * stain.yRatio);
    context.rotate(stain.angle);
    context.scale(1, stain.squash);

    const gradient = context.createRadialGradient(0, 0, radius * 0.1, 0, 0, radius);
    gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${Math.min(0.85, alpha).toFixed(3)})`);
    gradient.addColorStop(0.6, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.45).toFixed(3)})`);
    gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

    context.fillStyle = gradient;
    context.beginPath();
    context.arc(0, 0, radius, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }
}

/**
 * フィルム端からの焦げ・感光帯（エッジ焼け）を描画する。
 */
function drawEdgeBurns(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  edgeBurns: ReadonlyArray<EdgeBurnSpec>,
): void {
  for (const burn of edgeBurns) {
    if (decay <= burn.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - burn.threshold) / (1 - burn.threshold));
    const alpha = Math.min(0.9, progress * burn.maxAlpha * (0.75 + decay * 0.4));
    const [r, g, b] = burn.rgb;

    let x0 = 0;
    let y0 = 0;
    let x1 = 0;
    let y1 = 0;
    const depthScale = 0.65 + progress * 0.65;

    if (burn.edge === 0) {
      x1 = width * burn.depthRatio * depthScale;
    } else if (burn.edge === 1) {
      x0 = width;
      x1 = width - width * burn.depthRatio * depthScale;
    } else if (burn.edge === 2) {
      y1 = height * burn.depthRatio * depthScale;
    } else {
      y0 = height;
      y1 = height - height * burn.depthRatio * depthScale;
    }

    context.save();
    context.globalCompositeOperation = burn.composite;
    const gradient = context.createLinearGradient(x0, y0, x1, y1);
    gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`);
    gradient.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.35).toFixed(3)})`);
    gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
    context.restore();
  }
}

/**
 * フィルム端からの多様な光漏れ（ライトリーク）をスクリーン合成で描画する。
 * `decay > 0.7` になると光漏れが画面中央側へ大きく侵食する。
 */
function drawLightLeaks(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  lightLeaks: ReadonlyArray<LightLeakSpec>,
): void {
  const diagonal = Math.hypot(width, height);
  const overflowBoost = decay > 0.7 ? 1 + ((decay - 0.7) / 0.3) * 0.75 : 1;

  context.save();
  context.globalCompositeOperation = 'screen';

  for (const leak of lightLeaks) {
    if (decay <= leak.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - leak.threshold) / (1 - leak.threshold));
    const alpha = Math.min(0.95, progress * leak.maxAlpha * (0.8 + (overflowBoost - 1) * 0.5));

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

    const baseRadius = diagonal * leak.radiusRatio * (0.65 + 0.35 * progress) * overflowBoost;
    const [r, g, b] = leak.rgb;

    context.save();
    context.translate(originX, originY);
    context.rotate(leak.angle);
    context.scale(1, leak.squash);

    const gradient = context.createRadialGradient(0, 0, 0, 0, 0, baseRadius);
    gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`);
    gradient.addColorStop(0.45, `rgba(${r}, ${Math.max(0, g - 25)}, ${b}, ${(alpha * 0.55).toFixed(3)})`);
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
 * 曲線・斜め・途切れ傷および微細ダストを描画する。
 */
function drawScratchesAndDust(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  scratches: ReadonlyArray<ScratchSpec>,
  dusts: ReadonlyArray<DustSpec>,
): void {
  context.save();

  for (const scratch of scratches) {
    if (decay <= scratch.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - scratch.threshold) / (1 - scratch.threshold));
    const alpha = (0.14 + 0.42 * progress).toFixed(3);

    const x1 = scratch.x1Ratio * width;
    const y1 = scratch.y1Ratio * height;
    const x2 = scratch.x2Ratio * width;
    const y2 = scratch.y2Ratio * height;
    const cx = scratch.cxRatio * width;
    const cy = scratch.cyRatio * height;

    context.save();
    context.strokeStyle = scratch.isBright
      ? `rgba(255, 246, 224, ${alpha})`
      : `rgba(28, 18, 12, ${alpha})`;
    context.lineWidth = scratch.lineWidth;
    if (scratch.kind === 'dashed') {
      context.setLineDash([scratch.dashLength, scratch.dashGap]);
    }
    context.beginPath();
    context.moveTo(x1, y1);
    if (scratch.kind === 'curved') {
      context.quadraticCurveTo(cx, cy, x2, y2);
    } else {
      context.lineTo(x2, y2);
    }
    context.stroke();
    context.restore();
  }

  for (const dust of dusts) {
    if (decay <= dust.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - dust.threshold) / (1 - dust.threshold));
    const alpha = (0.15 + 0.4 * progress).toFixed(3);

    context.fillStyle = dust.isBright
      ? `rgba(255, 244, 220, ${alpha})`
      : `rgba(24, 16, 10, ${alpha})`;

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
 * 終末域（decay > 0.78）で終末モードに応じた感光・焼損・崩壊ベールを追い打ち描画する。
 */
function drawTerminalVeil(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
  profile: FilmDecayProfile,
): void {
  if (decay <= 0.78) {
    return;
  }

  const progress = Math.min(1, (decay - 0.78) / 0.22);
  const eased = Math.pow(progress, 1.25);
  const [r, g, b] = profile.terminalRgb;

  const centerX = width * (0.5 + profile.vignetteOffsetX * 0.5);
  const centerY = height * (0.5 + profile.vignetteOffsetY * 0.5);
  const diagonal = Math.hypot(width, height);

  context.save();
  const gradient = context.createRadialGradient(
    centerX,
    centerY,
    diagonal * 0.05,
    centerX,
    centerY,
    diagonal * 0.65,
  );
  gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${(eased * 0.62).toFixed(3)})`);
  gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, ${(eased * 0.88).toFixed(3)})`);
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  context.restore();
}

/**
 * 終盤以降の像の滲み・溶解を再現するため、一時縮小→元サイズ補間拡大したピクセル配列を生成する。
 * `decay <= profile.blurStartDecay` の場合は元配列をそのまま返す。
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
  const scale = Math.max(0.03, 1 - Math.pow(blurProgress, 1.35) * 0.965);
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
 * キャッシュされた未加工 `ImageData` を基準に滲み・ピクセルエフェクト・周辺減光・シミ・光漏れ・傷を合成し、
 * 指定された Canvas へ描画する。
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

  // 常時適用: 対角線基準の周辺減光（個体別のわずかな片ボケ偏り付き）
  drawVignette(context, decoded.width, decoded.height, decay, profile);

  // 経年劣化時のみ: シード固有の有機的シミ・エッジ焼け・光漏れ・不定形傷・ダスト・終末ベールを重ねる
  if (decay > 0) {
    const { lightLeaks, scratches, stains, edgeBurns, dusts } = buildOverlaySpecs(
      options.seed,
      profile,
    );
    drawStains(context, decoded.width, decoded.height, decay, stains);
    drawEdgeBurns(context, decoded.width, decoded.height, decay, edgeBurns);
    drawLightLeaks(context, decoded.width, decoded.height, decay, lightLeaks);
    drawScratchesAndDust(context, decoded.width, decoded.height, decay, scratches, dusts);
    drawTerminalVeil(context, decoded.width, decoded.height, decay, profile);
  }
}

/**
 * 現在の Canvas 描画内容を PNG Blob として書き出す。
 *
 * @param canvas 現像対象の HTMLCanvasElement
 * @returns PNG 形式の Blob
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
