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
  /** フィルム粒子・光漏れ・傷の決定性シード */
  seed: number;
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
  /** 発色 RGB（暖色アンバー〜レッド） */
  rgb: readonly [number, number, number];
  /** 出現開始しきい値 */
  threshold: number;
  /** 最大不透明度 */
  maxAlpha: number;
}

/** 縦線スクラッチの事前計算パラメータ */
interface ScratchSpec {
  /** 水平位置（0.0〜1.0） */
  xRatio: number;
  /** 開始垂直位置（0.0〜1.0） */
  yStartRatio: number;
  /** 線分の長さ比（0.0〜1.0） */
  lengthRatio: number;
  /** わずかな傾き */
  tiltRatio: number;
  /** 線幅（px） */
  lineWidth: number;
  /** 白傷（乳剤剥がれ）か暗傷か */
  isBright: boolean;
  /** 出現しきい値（0.0〜1.0） */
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
  /** 出現しきい値（0.0〜1.0） */
  threshold: number;
}

/** 光漏れパターン候補（アンバー／オレンジ／ディープレッド） */
const LIGHT_LEAK_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [255, 138, 42],
  [255, 92, 32],
  [245, 58, 28],
  [255, 172, 68],
];

const MAX_SCRATCH_COUNT = 18;
const MAX_DUST_COUNT = 42;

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
 * フィルムのピクセル単位エフェクト（トイカメラ補正＋経年劣化＋フィルム粒子）を適用する純粋関数。
 * 元配列 `sourcePixels` は一切変更せず、新しい `Uint8ClampedArray` を返す。
 *
 * アルゴリズム構成:
 * 1. 常時適用（トイカメラ基礎トーン）:
 *    - 中心値 128 を基準に軽いコントラスト強調（1.08倍）をかけ、プラスチックレンズ特有のメリハリを付与。
 *    - R/G を微増、B を微減させて暖色寄り（ビンテージフィルム調）へカラーシフト。
 * 2. 経年劣化（`decay` を 0..1 にクランプして適用）:
 *    - 色褪せ（彩度低下）: ITU-R BT.601 輝度へ向けて RGB を最大 42% 補間し褪色を表現。
 *    - 黒浮き・白沈み: ダイナミックレンジを `[blackLift, 255 - whiteDrop]` へ圧縮し、
 *      シャドウが持ち上がりハイライトが沈んだ眠いトーンを作る。
 *    - 黄ばみ（アンバーシフト）: R/G を微増・B を減衰させ、印画紙／ネガの酸化黄変を再現。
 *    - フィルム粒子ノイズ: 32bit 安全 LCG（`nextUint32`）で画素ごとに三角分布ノイズ `[-1, 1]` を生成。
 *      `decay` に関わらず同一シードから決まった順序で LCG を進めることで、
 *      劣化が進むほど同じ粒子パターンが自然に濃くなる決定性を保証する。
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
  const pixelCount = Math.min(Math.floor(sourcePixels.length / 4), Math.floor(width) * Math.floor(height));
  const decay = clampDecay(options.decay);

  // 常時適用するトイカメラ風の軽いコントラストと暖色シフト定数
  const baseContrast = 1.08;
  const baseWarmR = 5;
  const baseWarmG = 2;
  const baseWarmB = -5;

  // 経年劣化による色褪せ・ダイナミックレンジ圧縮・黄ばみ・粒子の係数
  const desaturateAmount = decay * 0.42;
  const blackLift = decay * 30;
  const whiteDrop = decay * 18;
  const rangeScale = (255 - blackLift - whiteDrop) / 255;

  const yellowShiftR = decay * 14;
  const yellowShiftG = decay * 9;
  const yellowShiftB = decay * -18;
  const grainAmplitude = decay * 32;

  let rngState = options.seed >>> 0;

  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;

    // 1. 常時適用: トイカメラ風コントラスト補正＋暖色シフト（0〜255 にクランプして次段へ渡す）
    let r = (sourcePixels[offset] - 128) * baseContrast + 128 + baseWarmR;
    let g = (sourcePixels[offset + 1] - 128) * baseContrast + 128 + baseWarmG;
    let b = (sourcePixels[offset + 2] - 128) * baseContrast + 128 + baseWarmB;

    r = r < 0 ? 0 : r > 255 ? 255 : r;
    g = g < 0 ? 0 : g > 255 ? 255 : g;
    b = b < 0 ? 0 : b > 255 ? 255 : b;

    // 同一シードで常に同じ位置に同じ粒子パターンが現れるよう、LCG は毎ピクセル決定的に進行させる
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

      // 2c. 経年黄ばみ（アンバー方向へのカラーキャスト）
      r += yellowShiftR;
      g += yellowShiftG;
      b += yellowShiftB;

      // 2d. フィルム粒子ノイズ（32bit 乱数の上下 16bit を加算した三角分布で自然な銀塩粒状感を生成）
      const upperNorm = (rngState >>> 16) / 65535;
      const lowerNorm = (rngState & 0xffff) / 65535;
      const triangularNoise = upperNorm + lowerNorm - 1;
      const grain = triangularNoise * grainAmplitude;

      r += grain;
      g += grain;
      b += grain;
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
 * シード値から光漏れ・傷・ダストの幾何配置を決定的に生成する。
 * `decay` に依存せず常に同一の乱数消費順序で生成するため、
 * 閲覧を重ねても同じ場所から劣化が自然に進行する。
 *
 * @param seed 32bit シード値
 * @returns 光漏れ・スクラッチ・ダストの決定性パラメータ群
 */
function buildOverlaySpecs(seed: number): {
  lightLeaks: LightLeakSpec[];
  scratches: ScratchSpec[];
  dusts: DustSpec[];
} {
  const prng = createPrng(seed);

  const lightLeaks: LightLeakSpec[] = [];
  for (let i = 0; i < 2; i += 1) {
    const paletteIndex = Math.floor(prng() * LIGHT_LEAK_PALETTE.length) % LIGHT_LEAK_PALETTE.length;
    lightLeaks.push({
      edge: Math.floor(prng() * 4) % 4,
      alongRatio: 0.15 + prng() * 0.7,
      radiusRatio: 0.28 + prng() * 0.26,
      squash: 0.55 + prng() * 0.45,
      angle: (prng() - 0.5) * 0.8,
      rgb: LIGHT_LEAK_PALETTE[paletteIndex],
      threshold: i === 0 ? 0.02 : 0.28,
      maxAlpha: i === 0 ? 0.58 : 0.44,
    });
  }

  const scratches: ScratchSpec[] = [];
  for (let i = 0; i < MAX_SCRATCH_COUNT; i += 1) {
    scratches.push({
      xRatio: 0.04 + prng() * 0.92,
      yStartRatio: prng() * 0.65,
      lengthRatio: 0.14 + prng() * 0.68,
      tiltRatio: (prng() - 0.5) * 0.03,
      lineWidth: 0.5 + prng() * 1.1,
      isBright: prng() > 0.35,
      threshold: (i / MAX_SCRATCH_COUNT) * 0.85,
    });
  }

  const dusts: DustSpec[] = [];
  for (let i = 0; i < MAX_DUST_COUNT; i += 1) {
    dusts.push({
      xRatio: prng(),
      yRatio: prng(),
      radius: 0.5 + prng() * 1.6,
      angle: prng() * Math.PI,
      stretch: 0.5 + prng() * 0.9,
      isBright: prng() > 0.45,
      threshold: (i / MAX_DUST_COUNT) * 0.85,
    });
  }

  return { lightLeaks, scratches, dusts };
}

/**
 * 縦長・横長・正方形のいずれの解像度でも違和感のない周辺減光（ビネット）を描画する。
 * 対角線長 `Math.hypot(w, h)` を基準に放射グラデーション半径を算出し、
 * 常時適用のトイカメラ周辺減光に加えて、経年劣化に応じたわずかな周囲の沈み込みを与える。
 *
 * @param context Canvas 2D コンテキスト
 * @param width 描画幅（px）
 * @param height 描画高さ（px）
 * @param decay 正規化済み劣化度（0.0〜1.0）
 */
function drawVignette(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  decay: number,
): void {
  const centerX = width / 2;
  const centerY = height / 2;
  const diagonal = Math.hypot(width, height);
  const innerRadius = diagonal * 0.24;
  const outerRadius = diagonal * 0.62;

  const midAlpha = (0.08 + decay * 0.07).toFixed(3);
  const edgeAlpha = (0.38 + decay * 0.22).toFixed(3);

  const gradient = context.createRadialGradient(
    centerX,
    centerY,
    innerRadius,
    centerX,
    centerY,
    outerRadius,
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
 * フィルム端からの暖色系光漏れ（ライトリーク）をスクリーン合成で描画する。
 *
 * @param context Canvas 2D コンテキスト
 * @param width 描画幅（px）
 * @param height 描画高さ（px）
 * @param decay 正規化済み劣化度（0.0〜1.0）
 * @param lightLeaks 事前生成された光漏れパラメータ一覧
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
    const progress = (decay - leak.threshold) / (1 - leak.threshold);
    const alpha = Math.min(1, progress) * leak.maxAlpha;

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
    gradient.addColorStop(0.42, `rgba(${r}, ${Math.max(0, g - 25)}, ${b}, ${(alpha * 0.55).toFixed(3)})`);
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
 * シード固定の縦線スクラッチおよび微細ダストを描画する。
 *
 * @param context Canvas 2D コンテキスト
 * @param width 描画幅（px）
 * @param height 描画高さ（px）
 * @param decay 正規化済み劣化度（0.0〜1.0）
 * @param scratches 事前生成された縦線スクラッチ一覧
 * @param dusts 事前生成されたダスト一覧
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
    const alpha = (0.12 + 0.36 * progress).toFixed(3);

    const startX = scratch.xRatio * width;
    const startY = scratch.yStartRatio * height;
    const endX = startX + scratch.tiltRatio * width;
    const endY = Math.min(height, startY + scratch.lengthRatio * height);

    context.strokeStyle = scratch.isBright
      ? `rgba(255, 246, 224, ${alpha})`
      : `rgba(28, 18, 12, ${alpha})`;
    context.lineWidth = scratch.lineWidth;
    context.beginPath();
    context.moveTo(startX, startY);
    context.lineTo(endX, endY);
    context.stroke();
  }

  for (const dust of dusts) {
    if (decay <= dust.threshold) {
      continue;
    }
    const progress = Math.min(1, (decay - dust.threshold) / (1 - dust.threshold));
    const alpha = (0.14 + 0.34 * progress).toFixed(3);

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
 * キャッシュされた未加工 `ImageData` を基準にピクセルエフェクト・周辺減光・光漏れ・傷を合成し、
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
  const processedPixels = applyFilmPixelEffects(
    decoded.imageData.data,
    decoded.width,
    decoded.height,
    { decay, seed: options.seed },
  );

  const outputImageData = context.createImageData(decoded.width, decoded.height);
  outputImageData.data.set(processedPixels);
  context.putImageData(outputImageData, 0, 0);

  // 常時適用: 対角線基準の周辺減光
  drawVignette(context, decoded.width, decoded.height, decay);

  // 経年劣化時のみ: シード固定の光漏れ・縦線傷・ダストを劣化度に応じて重ねる
  if (decay > 0) {
    const { lightLeaks, scratches, dusts } = buildOverlaySpecs(options.seed);
    drawLightLeaks(context, decoded.width, decoded.height, decay, lightLeaks);
    drawScratchesAndDust(context, decoded.width, decoded.height, decay, scratches, dusts);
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
