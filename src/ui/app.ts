/**
 * .film Lab アプリケーション UI コントローラ。
 * すべてのユーザー由来文字列は textContent で描画し、XSS を防止する。
 */

import { calculateDecay, estimateRemainingViews } from '../core/decay';
import {
  decodeFilm,
  FilmFormatError,
  incrementFilmViewCount,
  updateFilmSeed,
} from '../core/filmFormat';
import { convertImageFileToFilm } from '../core/imageConverter';
import {
  createDownscaledFilmImage,
  decodeFilmImageToImageData,
  describeFilmDecayProfile,
  exportCanvasToPngBlob,
  renderFilmToCanvas,
  type DecodedFilmImage,
} from '../core/renderer';
import {
  downloadBlob,
  openFilmWithPicker,
  overwriteFilmFile,
  registerFilmLaunchConsumer,
  sanitizeBaseName,
  supportsFileSystemAccess,
} from '../io/fileAccess';
import { setupInstallPrompt } from '../io/pwa';
import type { ParsedFilm } from '../types/film';

/** 現在プレビュー中のフィルム状態 */
interface FilmSessionState {
  fileName: string;
  baseName: string;
  bytes: Uint8Array;
  parsed: ParsedFilm;
  decoded: DecodedFilmImage;
  handle: FileSystemFileHandle | null;
}

/** ステータスメッセージの表示トーン */
type StatusTone = 'neutral' | 'info' | 'success' | 'warning';

/** サポート対象の画像拡張子と MIME マップ */
const EXTENSION_TO_MIME: Record<string, 'image/jpeg' | 'image/png' | 'image/webp'> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * テキストノード等を設定して要素を生成するヘルパー関数。
 * innerHTML を使わずに安全な DOM 構築を行う。
 */
function createElement<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tagName);
  if (className) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

/**
 * UNIX ミリ秒タイムスタンプをローカル日時文字列に整形する。
 */
function formatLocalTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    return '不明';
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return '不明';
  }
  return date.toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * 32bit シード値を 8桁の16進表記に整形する。
 */
function formatSeedHex(seed: number): string {
  return `0x${(seed >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

/**
 * ファイル名や MIME から通常画像の MIME タイプを判定する。
 * 対応外の場合は null を返す。
 */
function resolveSupportedImageMime(file: File): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (
    file.type === 'image/jpeg' ||
    file.type === 'image/png' ||
    file.type === 'image/webp'
  ) {
    return file.type;
  }
  const lower = file.name.toLowerCase();
  for (const [ext, mime] of Object.entries(EXTENSION_TO_MIME)) {
    if (lower.endsWith(ext)) {
      return mime;
    }
  }
  return null;
}

/**
 * エラーオブジェクトから安全な表示用メッセージを抽出する。
 */
function extractErrorMessage(error: unknown): string {
  if (error instanceof FilmFormatError) {
    return error.message;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'ファイルの処理中に予期しないエラーが発生しました。';
}

/**
 * `.film Lab` アプリケーションを指定されたコンテナ要素にマウントする。
 * @param rootElement マウント先のルート要素
 */
export function mountFilmLabApp(rootElement: HTMLElement): void {
  const hasFilePickerApi = supportsFileSystemAccess();

  let currentSession: FilmSessionState | null = null;
  let isProcessing = false;
  let activeLastViewCancel: (() => void) | null = null;

  // ルート初期化
  rootElement.replaceChildren();

  const shell = createElement('div', 'app-shell');

  // --- ヘッダー ---
  const header = createElement('header', 'lab-header');
  const brandBlock = createElement('div', 'brand-block');
  const brandMark = createElement('span', 'brand-mark', '.film');
  const brandTextWrap = createElement('div');
  const title = createElement('h1', 'brand-title', '.film Lab');
  const subtitle = createElement(
    'p',
    'brand-subtitle',
    '開くたびに少しずつ色褪せ、傷つくデジタルフィルム現像室'
  );
  brandTextWrap.append(title, subtitle);
  brandBlock.append(brandMark, brandTextWrap);

  const headerActions = createElement('div', 'header-actions');
  const installPwaBtn = createElement(
    'button',
    'btn btn-accent-outline btn-compact',
    'アプリをインストール（ダブルクリック対応）'
  );
  installPwaBtn.type = 'button';
  installPwaBtn.id = 'install-pwa-btn';
  installPwaBtn.hidden = true;

  const apiBadge = createElement(
    'span',
    'header-badge',
    hasFilePickerApi
      ? '自動上書き対応 (File System Access API)'
      : '互換モード (手動保存フォールバック)'
  );
  headerActions.append(installPwaBtn, apiBadge);
  header.append(brandBlock, headerActions);

  // --- エラーバナー ---
  const errorBanner = createElement('div', 'error-banner');
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;
  const errorBody = createElement('div', 'error-banner-body');
  const errorTitle = createElement('div', 'error-banner-title', '読み込みエラー');
  const errorMessageEl = createElement('div', 'error-banner-message');
  errorBody.append(errorTitle, errorMessageEl);
  const errorCloseBtn = createElement('button', 'error-close-btn', '閉じる');
  errorCloseBtn.type = 'button';
  errorBanner.append(errorBody, errorCloseBtn);

  // --- メインワークスペース ---
  const workspace = createElement('main', 'lab-workspace');

  // 左カラム: フィルムステージ
  const stagePanel = createElement('section', 'stage-panel');
  const topSprocket = createElement('div', 'film-sprocket-strip');
  topSprocket.setAttribute('aria-hidden', 'true');
  const bottomSprocket = createElement('div', 'film-sprocket-strip bottom');
  bottomSprocket.setAttribute('aria-hidden', 'true');

  const stageBody = createElement('div', 'stage-body');
  const dropzone = createElement('div', 'dropzone');

  const dropzoneToolbar = createElement('div', 'dropzone-toolbar');
  const dropzoneHint = createElement(
    'p',
    'dropzone-hint',
    'JPEG / PNG / WebP または .film ファイルをドロップ、もしくはボタンから選択'
  );
  const inputActions = createElement('div', 'input-actions');

  const openPickerBtn = createElement(
    'button',
    'btn btn-primary',
    '.film を開く（自動更新）'
  );
  openPickerBtn.type = 'button';
  openPickerBtn.id = 'open-film-picker-btn';
  if (!hasFilePickerApi) {
    openPickerBtn.hidden = true;
  }

  const filmFileInput = document.createElement('input');
  filmFileInput.type = 'file';
  filmFileInput.accept = '.film';
  filmFileInput.id = 'film-file-input';
  filmFileInput.className = 'sr-only';

  const filmFileLabel = createElement(
    'label',
    hasFilePickerApi ? 'btn' : 'btn btn-primary',
    hasFilePickerApi ? '.film を選択（手動保存）' : '.film を開く'
  );
  filmFileLabel.htmlFor = filmFileInput.id;

  const imageFileInput = document.createElement('input');
  imageFileInput.type = 'file';
  imageFileInput.accept = 'image/jpeg,image/png,image/webp';
  imageFileInput.id = 'image-file-input';
  imageFileInput.className = 'sr-only';

  const imageFileLabel = createElement(
    'label',
    'btn btn-accent-outline',
    '通常画像を .film に変換'
  );
  imageFileLabel.htmlFor = imageFileInput.id;

  inputActions.append(
    openPickerBtn,
    filmFileLabel,
    filmFileInput,
    imageFileLabel,
    imageFileInput
  );
  dropzoneToolbar.append(dropzoneHint, inputActions);

  const canvasFrame = createElement('div', 'canvas-frame');
  const canvas = document.createElement('canvas');
  canvas.className = 'film-canvas';
  canvas.id = 'film-preview-canvas';
  canvas.hidden = true;

  const emptyState = createElement('div', 'empty-state');
  const emptyCode = createElement('span', 'empty-state-code', 'FILM0001 / DARKROOM');
  const emptyTitle = createElement(
    'h2',
    'empty-state-title',
    'フィルムがまだ装填されていません'
  );
  const emptyDesc = createElement(
    'p',
    'empty-state-desc',
    '通常の写真（JPEG / PNG / WebP）を .film 形式へ変換するか、既存の .film ファイルを開いて経年変化を確かめてください。'
  );
  emptyState.append(emptyCode, emptyTitle, emptyDesc);

  const loadingOverlay = createElement('div', 'loading-overlay', '現像処理中...');
  loadingOverlay.hidden = true;

  const lastViewBadge = createElement(
    'div',
    'last-view-badge',
    'LAST VIEW — 最後の記憶が消えていきます…'
  );
  lastViewBadge.setAttribute('role', 'status');
  lastViewBadge.hidden = true;

  canvasFrame.append(canvas, emptyState, loadingOverlay, lastViewBadge);
  dropzone.append(dropzoneToolbar, canvasFrame);
  stageBody.append(dropzone);
  stagePanel.append(topSprocket, stageBody, bottomSprocket);

  // 右カラム: メタデータと操作パネル
  const controlPanel = createElement('aside', 'control-panel');

  const metaHeading = createElement('h2', 'panel-heading', 'Film Metadata');
  const statusBox = createElement(
    'div',
    'status-box',
    '待機中：ファイルを読み込むとここに保存状態が表示されます。'
  );
  statusBox.id = 'save-status-box';
  statusBox.dataset.tone = 'neutral';

  const metaList = createElement('dl', 'meta-list');

  const createMetaRow = (labelText: string, initialValue: string, id: string): HTMLElement => {
    const item = createElement('div', 'meta-item');
    const dt = createElement('dt', undefined, labelText);
    const dd = createElement('dd', undefined, initialValue);
    dd.id = id;
    item.append(dt, dd);
    return item;
  };

  const fileNameItem = createMetaRow('ファイル名', '—', 'meta-file-name');
  const createdAtItem = createMetaRow('作成日時', '—', 'meta-created-at');
  const viewCountItem = createMetaRow('閲覧回数', '—', 'meta-view-count');
  const remainingViewsItem = createMetaRow('残り閲覧目安', '—', 'meta-remaining-views');
  const decayProfileItem = createMetaRow('劣化傾向', '—', 'meta-decay-profile');
  const seedItem = createMetaRow('シード値', '—', 'meta-seed');
  const mimeItem = createMetaRow('内部形式 (MIME)', '—', 'meta-mime-type');

  // 劣化レベル表示（数値 + 視覚ゲージ）
  const decayItem = createElement('div', 'meta-item');
  const decayLabel = createElement('dt', undefined, '劣化レベル');
  const decayDd = createElement('dd');
  const decayWrap = createElement('div', 'decay-meter-wrap');
  const decayHeader = createElement('div', 'decay-meter-header');
  const decayPercentText = createElement('span', 'decay-value', '0%');
  decayPercentText.id = 'meta-decay-percent';
  const decayDetailText = createElement('span', undefined, '経過 0.0日');
  decayDetailText.id = 'meta-decay-detail';
  decayHeader.append(decayPercentText, decayDetailText);
  const decayTrack = createElement('div', 'decay-track');
  const decayFill = createElement('div', 'decay-fill');
  decayFill.id = 'meta-decay-fill';
  decayTrack.append(decayFill);
  decayWrap.append(decayHeader, decayTrack);
  decayDd.append(decayWrap);
  decayItem.append(decayLabel, decayDd);

  metaList.append(
    fileNameItem,
    createdAtItem,
    viewCountItem,
    remainingViewsItem,
    decayItem,
    decayProfileItem,
    seedItem,
    mimeItem
  );

  const actionHeading = createElement('h2', 'panel-heading', 'Darkroom Actions');
  const actionStack = createElement('div', 'action-stack');

  const simulateViewBtn = createElement(
    'button',
    'btn btn-accent-outline',
    '劣化テスト（+1回閲覧）'
  );
  simulateViewBtn.type = 'button';
  simulateViewBtn.id = 'simulate-view-btn';
  simulateViewBtn.disabled = true;

  const rerollSeedBtn = createElement(
    'button',
    'btn',
    '劣化パターン変更（シード再抽選）'
  );
  rerollSeedBtn.type = 'button';
  rerollSeedBtn.id = 'reroll-seed-btn';
  rerollSeedBtn.disabled = true;

  const exportPngBtn = createElement('button', 'btn', 'PNGで現像');
  exportPngBtn.type = 'button';
  exportPngBtn.id = 'export-png-btn';
  exportPngBtn.disabled = true;

  const saveFilmBtn = createElement('button', 'btn btn-primary', '.film ファイルを保存');
  saveFilmBtn.type = 'button';
  saveFilmBtn.id = 'save-film-btn';
  saveFilmBtn.disabled = true;

  const actionNote = createElement(
    'p',
    'action-note',
    '※「劣化テスト」と「劣化パターン変更」は元ファイルを上書きせず、プレビュー上の状態のみ更新します。'
  );

  actionStack.append(simulateViewBtn, rerollSeedBtn, exportPngBtn, saveFilmBtn, actionNote);
  controlPanel.append(
    metaHeading,
    statusBox,
    metaList,
    actionHeading,
    actionStack
  );

  workspace.append(stagePanel, controlPanel);

  // --- フッター ---
  const footer = createElement('footer', 'lab-footer');
  const privacyNotice = createElement(
    'span',
    'privacy-badge',
    '完全ブラウザ内処理（画像は外部送信されません）'
  );
  const formatSpecNote = createElement(
    'span',
    undefined,
    'Container: FILM0001 (32B Big-Endian Header)'
  );
  footer.append(privacyNotice, formatSpecNote);

  shell.append(header, errorBanner, workspace, footer);
  rootElement.append(shell);

  // DOM 参照ヘルパー
  const metaFileNameEl = fileNameItem.querySelector('dd');
  const metaCreatedAtEl = createdAtItem.querySelector('dd');
  const metaViewCountEl = viewCountItem.querySelector('dd');
  const metaRemainingViewsEl = remainingViewsItem.querySelector('dd');
  const metaDecayProfileEl = decayProfileItem.querySelector('dd');
  const metaSeedEl = seedItem.querySelector('dd');
  const metaMimeEl = mimeItem.querySelector('dd');

  const showError = (message: string): void => {
    errorMessageEl.textContent = message;
    errorBanner.hidden = false;
  };

  const clearError = (): void => {
    errorMessageEl.textContent = '';
    errorBanner.hidden = true;
  };

  const setSaveStatus = (text: string, tone: StatusTone): void => {
    statusBox.textContent = text;
    statusBox.dataset.tone = tone;
  };

  const cancelActiveLastView = (): void => {
    if (activeLastViewCancel) {
      activeLastViewCancel();
      activeLastViewCancel = null;
    }
    lastViewBadge.hidden = true;
  };

  /**
   * 現在のセッションのメタデータ表示と操作ボタンの有効状態を同期する。
   */
  const syncMetadataDisplay = (
    session: FilmSessionState,
    overrideDecay?: number
  ): void => {
    const { header: filmHeader } = session.parsed;
    const decayMetrics = calculateDecay(filmHeader.viewCount, filmHeader.createdAt);
    const displayDecay =
      overrideDecay !== undefined ? Math.min(1, Math.max(0, overrideDecay)) : decayMetrics.decay;
    const displayPercent = Math.round(displayDecay * 100);
    const remainingViews = estimateRemainingViews(decayMetrics.decay);

    if (metaFileNameEl) metaFileNameEl.textContent = session.fileName;
    if (metaCreatedAtEl) {
      metaCreatedAtEl.textContent = formatLocalTimestamp(filmHeader.createdAt);
    }
    if (metaViewCountEl) {
      metaViewCountEl.textContent = `${filmHeader.viewCount} 回`;
    }
    if (metaRemainingViewsEl) {
      if (remainingViews === 0) {
        metaRemainingViewsEl.textContent = '0 回（閲覧限界・寿命到達）';
        metaRemainingViewsEl.dataset.urgency = 'expired';
      } else if (remainingViews <= 3) {
        metaRemainingViewsEl.textContent = `あと ${remainingViews} 回（まもなく限界）`;
        metaRemainingViewsEl.dataset.urgency = 'warning';
      } else {
        metaRemainingViewsEl.textContent = `あと ${remainingViews} 回`;
        delete metaRemainingViewsEl.dataset.urgency;
      }
    }
    if (metaDecayProfileEl) {
      metaDecayProfileEl.textContent = describeFilmDecayProfile(filmHeader.seed);
    }
    if (metaSeedEl) {
      metaSeedEl.textContent = formatSeedHex(filmHeader.seed);
    }
    if (metaMimeEl) {
      metaMimeEl.textContent = filmHeader.mimeType;
    }

    decayPercentText.textContent = `${displayPercent}%`;
    decayDetailText.textContent = `経過 ${decayMetrics.elapsedDays.toFixed(1)}日`;
    decayFill.style.width = `${Math.min(100, Math.max(0, displayPercent))}%`;
    decayFill.dataset.state =
      displayDecay >= 1 ? 'expired' : displayDecay >= 0.75 ? 'critical' : 'normal';

    simulateViewBtn.disabled = isProcessing;
    rerollSeedBtn.disabled = isProcessing;
    exportPngBtn.disabled = isProcessing;
    saveFilmBtn.disabled = isProcessing;
  };

  /**
   * 最後の1回（寿命到達瞬間）に、目の前でリアルタイムに像が消滅していくラストビュー演出を再生する。
   */
  const playLastViewAnimation = (
    session: FilmSessionState,
    prevDecay: number,
    onComplete: () => void
  ): void => {
    cancelActiveLastView();

    const startDecay = Math.min(0.76, Math.max(0.52, prevDecay));
    const holdDurationMs = 650;
    const fadeDurationMs = 3600;
    const previewImage = createDownscaledFilmImage(session.decoded, 560);
    const seed = session.parsed.header.seed;

    let cancelled = false;
    let rafId = 0;
    let lastDrawTime = -Infinity;
    const startTime = performance.now();

    canvas.hidden = false;
    emptyState.hidden = true;
    lastViewBadge.hidden = false;

    const cleanup = (): void => {
      cancelled = true;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastViewBadge.hidden = true;
    };
    activeLastViewCancel = cleanup;

    // 開始フレームを即座に描画
    renderFilmToCanvas(canvas, previewImage, { decay: startDecay, seed });
    syncMetadataDisplay(session, startDecay);

    const tick = (now: number): void => {
      if (cancelled) {
        return;
      }

      const elapsed = now - startTime;
      if (elapsed >= holdDurationMs + fadeDurationMs) {
        activeLastViewCancel = null;
        lastViewBadge.hidden = true;
        renderFilmToCanvas(canvas, session.decoded, { decay: 1.0, seed });
        syncMetadataDisplay(session, 1.0);
        onComplete();
        return;
      }

      // 描画負荷を抑えるため約 20fps（50ms 間隔）にスロットリング
      if (now - lastDrawTime >= 50) {
        lastDrawTime = now;
        let currentDecay = startDecay;
        if (elapsed > holdDurationMs) {
          const t = Math.min(1, (elapsed - holdDurationMs) / fadeDurationMs);
          // 滑らかに加速しながら崩壊させるイージング
          const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          currentDecay = startDecay + (1 - startDecay) * eased;
        }
        renderFilmToCanvas(canvas, previewImage, { decay: currentDecay, seed });
        syncMetadataDisplay(session, currentDecay);
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
  };

  const setBusy = (busy: boolean): void => {
    isProcessing = busy;
    loadingOverlay.hidden = !busy;
    openPickerBtn.disabled = busy;
    filmFileInput.disabled = busy;
    imageFileInput.disabled = busy;
    const hasSession = currentSession !== null;
    simulateViewBtn.disabled = busy || !hasSession;
    rerollSeedBtn.disabled = busy || !hasSession;
    exportPngBtn.disabled = busy || !hasSession;
    saveFilmBtn.disabled = busy || !hasSession;
  };

  /**
   * 現在のセッション情報をもとに Canvas とメタデータ表示を同期する。
   */
  const renderCurrentSession = (): void => {
    if (!currentSession) {
      canvas.hidden = true;
      emptyState.hidden = false;
      if (metaFileNameEl) metaFileNameEl.textContent = '—';
      if (metaCreatedAtEl) metaCreatedAtEl.textContent = '—';
      if (metaViewCountEl) metaViewCountEl.textContent = '—';
      if (metaRemainingViewsEl) {
        metaRemainingViewsEl.textContent = '—';
        delete metaRemainingViewsEl.dataset.urgency;
      }
      if (metaDecayProfileEl) metaDecayProfileEl.textContent = '—';
      if (metaSeedEl) metaSeedEl.textContent = '—';
      if (metaMimeEl) metaMimeEl.textContent = '—';
      decayPercentText.textContent = '0%';
      decayDetailText.textContent = '経過 0.0日';
      decayFill.style.width = '0%';
      decayFill.dataset.state = 'normal';
      simulateViewBtn.disabled = true;
      rerollSeedBtn.disabled = true;
      exportPngBtn.disabled = true;
      saveFilmBtn.disabled = true;
      return;
    }

    const { header: filmHeader } = currentSession.parsed;
    const decayMetrics = calculateDecay(filmHeader.viewCount, filmHeader.createdAt);

    renderFilmToCanvas(canvas, currentSession.decoded, {
      decay: decayMetrics.decay,
      seed: filmHeader.seed,
    });

    canvas.hidden = false;
    emptyState.hidden = true;
    syncMetadataDisplay(currentSession);
  };

  /**
   * 読み込んだ .film バイナリを検証・画像デコードし、成功後にのみ閲覧回数を進める。
   */
  const loadFilmBytes = async (
    fileName: string,
    bytes: Uint8Array,
    handle: FileSystemFileHandle | null
  ): Promise<void> => {
    clearError();
    setBusy(true);

    try {
      // 1. ヘッダーおよび構造検証
      const parsed = decodeFilm(bytes);
      // 2. 画像本体デコードに成功した場合のみ、この先へ進む
      const decoded = await decodeFilmImageToImageData(parsed);

      // 3. デコード成功を確認してから閲覧回数を +1
      const prevDecay = calculateDecay(parsed.header.viewCount, parsed.header.createdAt).decay;
      const incremented = incrementFilmViewCount(bytes, 1);
      const nextParsed: ParsedFilm = {
        header: incremented.header,
        imageData: parsed.imageData,
      };

      const decayMetrics = calculateDecay(
        nextParsed.header.viewCount,
        nextParsed.header.createdAt
      );
      const isExpired = decayMetrics.decay >= 1;
      const isLastViewMoment = prevDecay < 1 && isExpired;

      let statusText: string;
      let statusTone: StatusTone;
      let autoOverwritten = false;

      if (handle !== null) {
        const overwriteResult = await overwriteFilmFile(handle, incremented.bytes);
        if (overwriteResult.overwritten) {
          autoOverwritten = true;
          statusText = isExpired
            ? '閲覧回数を自動更新しました。フィルムの寿命（劣化 100%）に達し、最後の記憶が消滅しました。'
            : '閲覧回数を自動更新しました';
          statusTone = isExpired ? 'warning' : 'success';
        } else {
          const reasonText = overwriteResult.reason ?? '書き込みできませんでした';
          statusText = isExpired
            ? `フィルムの寿命（劣化 100%）に達し、最後の記憶が消滅しました。元ファイルへの自動更新はスキップされました（${reasonText}）。`
            : `元ファイルへの自動更新をスキップしました（${reasonText}）。「.film ファイルを保存」から手動で保存できます。`;
          statusTone = 'warning';
        }
      } else if (hasFilePickerApi) {
        statusText = isExpired
          ? 'フィルムの寿命（劣化 100%）に達し、最後の記憶が消滅しました。（D&D／ファイル選択のため元ファイルは未変更）'
          : 'D&D／ファイル選択で開いたため元ファイルは上書きされません。更新版を残す場合は「.film ファイルを保存」を押してください。';
        statusTone = isExpired ? 'warning' : 'info';
      } else {
        statusText = isExpired
          ? 'フィルムの寿命（劣化 100%）に達し、最後の記憶が消滅しました。「.film ファイルを保存」からダウンロードできます。'
          : 'このブラウザは自動上書き非対応のため閲覧回数のみプレビュー更新しました。「.film ファイルを保存」からダウンロードできます。';
        statusTone = isExpired ? 'warning' : 'info';
      }

      cancelActiveLastView();
      currentSession = {
        fileName,
        baseName: sanitizeBaseName(fileName),
        bytes: incremented.bytes,
        parsed: nextParsed,
        decoded,
        handle,
      };

      if (isLastViewMoment) {
        const startMessage = autoOverwritten
          ? '閲覧回数を自動更新し、残り回数が 0 になりました。最後の記憶が目の前で消えていきます…'
          : '残り閲覧回数が 0 になりました。最後の記憶が目の前で消えていきます…';
        setSaveStatus(startMessage, 'warning');
        playLastViewAnimation(currentSession, prevDecay, () => {
          setSaveStatus(statusText, statusTone);
        });
      } else {
        setSaveStatus(statusText, statusTone);
        renderCurrentSession();
      }
    } catch (error: unknown) {
      // 破損ファイル時はエラーバナーを表示し、直前の正常な currentSession は破壊しない
      showError(extractErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 通常画像（JPEG / PNG / WebP）を .film 形式に変換して表示する。
   */
  const loadStandardImageFile = async (file: File): Promise<void> => {
    const resolvedMime = resolveSupportedImageMime(file);
    if (!resolvedMime) {
      showError(
        '対応していない画像形式です。JPEG、PNG、または WebP ファイルを選択してください。'
      );
      return;
    }

    clearError();
    setBusy(true);

    try {
      const targetBlob =
        file.type === resolvedMime ? file : new Blob([file], { type: resolvedMime });
      const converted = await convertImageFileToFilm(targetBlob);
      const decoded = await decodeFilmImageToImageData(converted.parsed);

      const baseName = sanitizeBaseName(file.name);
      const filmFileName = `${baseName}.film`;

      cancelActiveLastView();
      currentSession = {
        fileName: filmFileName,
        baseName,
        bytes: converted.bytes,
        parsed: converted.parsed,
        decoded,
        handle: null,
      };

      setSaveStatus(
        '通常画像から .film を生成しました（未保存）。「.film ファイルを保存」でダウンロードできます。',
        'info'
      );
      renderCurrentSession();
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  /**
   * File オブジェクトの種別を判定して適切な読み込み処理へ振り分ける。
   */
  const handleDroppedOrSelectedFile = async (file: File): Promise<void> => {
    if (file.name.toLowerCase().endsWith('.film')) {
      try {
        const buffer = await file.arrayBuffer();
        await loadFilmBytes(file.name, new Uint8Array(buffer), null);
      } catch (error: unknown) {
        showError(extractErrorMessage(error));
      }
      return;
    }

    if (resolveSupportedImageMime(file) !== null) {
      await loadStandardImageFile(file);
      return;
    }

    showError(
      '対応していないファイル形式です。.film、JPEG、PNG、WebP のいずれかを選択してください。'
    );
  };

  // --- イベントリスナー登録 ---

  errorCloseBtn.addEventListener('click', () => {
    clearError();
  });

  openPickerBtn.addEventListener('click', () => {
    if (isProcessing) return;
    void (async () => {
      try {
        const opened = await openFilmWithPicker();
        if (!opened) {
          return;
        }
        await loadFilmBytes(opened.name, opened.bytes, opened.handle);
      } catch (error: unknown) {
        showError(extractErrorMessage(error));
      }
    })();
  });

  filmFileInput.addEventListener('change', () => {
    const file = filmFileInput.files?.[0];
    filmFileInput.value = '';
    if (!file || isProcessing) return;
    void (async () => {
      try {
        const buffer = await file.arrayBuffer();
        await loadFilmBytes(file.name, new Uint8Array(buffer), null);
      } catch (error: unknown) {
        showError(extractErrorMessage(error));
      }
    })();
  });

  imageFileInput.addEventListener('change', () => {
    const file = imageFileInput.files?.[0];
    imageFileInput.value = '';
    if (!file || isProcessing) return;
    void loadStandardImageFile(file);
  });

  // ドラッグ＆ドロップ対応
  const preventDragDefault = (event: DragEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  dropzone.addEventListener('dragenter', (event) => {
    preventDragDefault(event);
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragover', (event) => {
    preventDragDefault(event);
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragleave', (event) => {
    preventDragDefault(event);
    const related = event.relatedTarget;
    if (related instanceof Node && dropzone.contains(related)) {
      return;
    }
    dropzone.classList.remove('is-dragover');
  });

  dropzone.addEventListener('drop', (event) => {
    preventDragDefault(event);
    dropzone.classList.remove('is-dragover');
    if (isProcessing) return;

    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    void handleDroppedOrSelectedFile(file);
  });

  // 劣化テスト（+1回閲覧）：元ファイルは上書きせず、保持中バイナリとプレビューのみ更新
  simulateViewBtn.addEventListener('click', () => {
    if (!currentSession || isProcessing) return;
    clearError();

    try {
      const prevDecay = calculateDecay(
        currentSession.parsed.header.viewCount,
        currentSession.parsed.header.createdAt
      ).decay;

      cancelActiveLastView();
      const incremented = incrementFilmViewCount(currentSession.bytes, 1);
      currentSession = {
        ...currentSession,
        bytes: incremented.bytes,
        parsed: {
          header: incremented.header,
          imageData: currentSession.parsed.imageData,
        },
      };

      const nextDecay = calculateDecay(
        incremented.header.viewCount,
        incremented.header.createdAt
      );
      const isLastViewMoment = prevDecay < 1 && nextDecay.decay >= 1;

      if (isLastViewMoment) {
        setSaveStatus(
          '残り閲覧回数が 0 になりました。最後の記憶が目の前で消えていきます…',
          'warning'
        );
        playLastViewAnimation(currentSession, prevDecay, () => {
          setSaveStatus(
            'フィルムの寿命（劣化 100%）に達し、最後の記憶が消滅しました。',
            'warning'
          );
        });
      } else if (nextDecay.decay >= 1) {
        setSaveStatus(
          'フィルムの寿命に達しました（劣化 100%）。画像は完全に劣化し判別できなくなりました。',
          'warning'
        );
        renderCurrentSession();
      } else {
        setSaveStatus(
          '劣化テスト（+1回閲覧）を適用しました。元ファイルは変更されていません。保存するには「.film ファイルを保存」を使用してください。',
          'info'
        );
        renderCurrentSession();
      }
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    }
  });

  // 劣化パターン変更（シード再抽選）：元ファイルは上書きせず、シードのみ差し替えて再描画
  rerollSeedBtn.addEventListener('click', () => {
    if (!currentSession || isProcessing) return;
    clearError();

    try {
      cancelActiveLastView();
      const updated = updateFilmSeed(currentSession.bytes);
      currentSession = {
        ...currentSession,
        bytes: updated.bytes,
        parsed: {
          header: updated.header,
          imageData: currentSession.parsed.imageData,
        },
      };

      const profileLabel = describeFilmDecayProfile(updated.header.seed);
      setSaveStatus(
        `劣化パターンを変更しました（${profileLabel}）。元ファイルは未変更です。`,
        'info'
      );
      renderCurrentSession();
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    }
  });

  // PNGで現像
  exportPngBtn.addEventListener('click', () => {
    if (!currentSession || isProcessing) return;
    clearError();
    setBusy(true);

    void (async () => {
      try {
        const pngBlob = await exportCanvasToPngBlob(canvas);
        downloadBlob(pngBlob, `${currentSession.baseName}_developed.png`);
        setSaveStatus('現在の劣化状態で PNG を現像・ダウンロードしました。', 'success');
      } catch (error: unknown) {
        showError(extractErrorMessage(error));
      } finally {
        setBusy(false);
      }
    })();
  });

  // .film ファイルを保存
  saveFilmBtn.addEventListener('click', () => {
    if (!currentSession || isProcessing) return;
    clearError();

    try {
      const filmBlob = new Blob([new Uint8Array(currentSession.bytes)], {
        type: 'application/octet-stream',
      });
      downloadBlob(filmBlob, `${currentSession.baseName}.film`);
      setSaveStatus('現在の .film ファイルをダウンロードしました。', 'success');
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    }
  });

  const installController = setupInstallPrompt((canInstall: boolean) => {
    installPwaBtn.hidden = !canInstall;
  });

  installPwaBtn.addEventListener('click', () => {
    void (async () => {
      const accepted = await installController.promptInstall();
      if (accepted) {
        setSaveStatus(
          'アプリをインストールしました。エクスプローラーで .film ファイルをダブルクリックすると直接開けます。',
          'success'
        );
      }
    })();
  });

  registerFilmLaunchConsumer(
    async (opened) => {
      await loadFilmBytes(opened.name, opened.bytes, opened.handle);
    },
    (error: unknown) => {
      showError(extractErrorMessage(error));
    }
  );

  renderCurrentSession();
}
