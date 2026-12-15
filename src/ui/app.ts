/**
 * .film Lab 極ミニマル写真ビューア UI コントローラ。
 * 開く（アップロード）・保存・写真クリックでの経年劣化進行のみを提供する。
 * すべてのユーザー由来文字列は textContent で描画し、XSS を防止する。
 */

import { calculateDecay } from '../core/decay';
import {
  decodeFilm,
  FilmFormatError,
  MAX_UINT32,
  setFilmViewCount,
} from '../core/filmFormat';
import { convertImageFileToFilm } from '../core/imageConverter';
import {
  createWorkingFilmImage,
  decodeFilmImageToImageData,
  renderFilmToCanvas,
  type DecodedFilmImage,
} from '../core/renderer';
import {
  canvasToPngBlob,
  createSerializedFileWriter,
  downloadBlob,
  extractDroppedFilmInput,
  openMediaWithPicker,
  registerFilmLaunchConsumer,
  sanitizeBaseName,
  supportsFileSystemAccess,
} from '../io/fileAccess';
import {
  getRecordedTouchMarks,
  getRecordedViewCount,
  MAX_TOUCH_MARKS_PER_FILM,
  recordFilmTouchMarks,
  recordFilmViewCount,
  type TouchMark,
} from '../io/viewLedger';
import type { ParsedFilm } from '../types/film';

/** 現在閲覧中のフィルム状態 */
interface FilmSessionState {
  baseName: string;
  bytes: Uint8Array;
  parsed: ParsedFilm;
  decoded: DecodedFilmImage;
  handle: FileSystemFileHandle | null;
  pendingOverwrite: boolean;
  touchMarks: TouchMark[];
}

/** サポート対象の画像拡張子と MIME マップ */
const EXTENSION_TO_MIME: Record<string, 'image/jpeg' | 'image/png' | 'image/webp'> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * テキストノード等を設定して要素を生成するヘルパー関数。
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
 * ファイル名や MIME から通常画像の MIME タイプを判定する。
 * 対応外の場合は null を返す。
 */
function resolveSupportedImageMime(
  file: File
): 'image/jpeg' | 'image/png' | 'image/webp' | null {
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
  return 'ファイルの処理中にエラーが発生しました。';
}

/**
 * `.film Lab` アプリケーションを指定されたコンテナ要素にマウントする。
 * @param rootElement マウント先のルート要素
 */
export function mountFilmLabApp(rootElement: HTMLElement): void {
  const hasFilePickerApi = supportsFileSystemAccess();
  const fileWriter = createSerializedFileWriter();

  let currentSession: FilmSessionState | null = null;
  let isProcessing = false;
  let activeTouchAnimationCancel: (() => void) | null = null;
  let dragSession: {
    pointerId: number;
    session: FilmSessionState;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    isDragging: boolean;
    strokeMarks: TouchMark[];
    workingImage: DecodedFilmImage;
    lastPreviewTime: number;
  } | null = null;

  rootElement.replaceChildren();

  const shell = createElement('div', 'app-shell');

  // --- 上部ミニマルバー（ロゴ＋「開く」「PNG保存」「.film保存」のみ） ---
  const topBar = createElement('header', 'top-bar');
  const brandMark = createElement('span', 'brand-mark', '.film');
  const barActions = createElement('div', 'bar-actions');

  const openFileBtn = createElement('button', 'btn', '開く');
  openFileBtn.type = 'button';
  openFileBtn.id = 'open-file-btn';

  const savePngBtn = createElement('button', 'btn', 'PNG保存');
  savePngBtn.type = 'button';
  savePngBtn.id = 'save-png-btn';
  savePngBtn.disabled = true;

  const saveFilmBtn = createElement('button', 'btn btn-primary', '.film保存');
  saveFilmBtn.type = 'button';
  saveFilmBtn.id = 'save-film-btn';
  saveFilmBtn.disabled = true;

  const mediaFileInput = document.createElement('input');
  mediaFileInput.type = 'file';
  mediaFileInput.accept = '.film,image/jpeg,image/png,image/webp';
  mediaFileInput.id = 'media-file-input';
  mediaFileInput.className = 'sr-only';

  barActions.append(openFileBtn, savePngBtn, saveFilmBtn, mediaFileInput);
  topBar.append(brandMark, barActions);

  // --- エラーバナー（異常ファイル読み込み時のみ表示） ---
  const errorBanner = createElement('div', 'error-banner');
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;
  const errorMessageEl = createElement('span', 'error-banner-message');
  const errorCloseBtn = createElement('button', 'error-close-btn', '×');
  errorCloseBtn.type = 'button';
  errorCloseBtn.setAttribute('aria-label', '閉じる');
  errorBanner.append(errorMessageEl, errorCloseBtn);

  // --- 中央写真ステージ ---
  const viewerStage = createElement('main', 'viewer-stage');

  const emptyFrame = createElement('button', 'empty-frame');
  emptyFrame.type = 'button';
  emptyFrame.id = 'empty-open-trigger';
  const emptyMark = createElement('span', 'empty-mark', '.film');
  emptyFrame.append(emptyMark);

  const canvas = document.createElement('canvas');
  canvas.className = 'film-canvas';
  canvas.id = 'film-preview-canvas';
  canvas.hidden = true;

  viewerStage.append(emptyFrame, canvas);

  shell.append(topBar, errorBanner, viewerStage);
  rootElement.append(shell);

  const showError = (message: string): void => {
    errorMessageEl.textContent = message;
    errorBanner.hidden = false;
  };

  const clearError = (): void => {
    errorMessageEl.textContent = '';
    errorBanner.hidden = true;
  };

  const cancelTouchAnimation = (): void => {
    if (activeTouchAnimationCancel) {
      activeTouchAnimationCancel();
      activeTouchAnimationCancel = null;
    }
  };

  /**
   * 閲覧寿命または保存上限に達しており、これ以上触れられない状態か判定する。
   */
  const isSessionTouchLocked = (session: FilmSessionState): boolean => {
    const decay = calculateDecay(
      session.parsed.header.viewCount,
      session.parsed.header.createdAt
    ).decay;
    return decay >= 1 || session.touchMarks.length >= MAX_TOUCH_MARKS_PER_FILM;
  };

  const syncCanvasLockState = (): void => {
    canvas.classList.toggle(
      'is-locked',
      currentSession !== null && isSessionTouchLocked(currentSession)
    );
  };

  /**
   * ポインター位置から Canvas 上の正規化座標（0.0〜1.0）を取得する。
   */
  const getNormalizedCanvasPoint = (event: PointerEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    return {
      x:
        rect.width > 0
          ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
          : 0.5,
      y:
        rect.height > 0
          ? Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
          : 0.5,
    };
  };

  /**
   * 触れた瞬間だけ時間が急速に進む 3 段階余韻アニメーションを再生する。
   * 既存の跡は動かさず、新しく触れた場所だけが「鮮やか → セピアの記憶 → 淡い光と粒」へほどけて定着する。
   */
  const animateTouchSettle = (
    session: FilmSessionState,
    newTouchStartIndex: number,
    focusX: number,
    focusY: number,
    durationMs: number
  ): void => {
    cancelTouchAnimation();

    const width = canvas.width;
    const height = canvas.height;
    const ctx = canvas.getContext('2d');
    if (!ctx || width <= 0 || height <= 0) {
      renderCurrentSession();
      return;
    }

    // 1. 触れる直前（またはドラッグプレビュー直後）の Canvas 状態
    const beforeCanvas = document.createElement('canvas');
    beforeCanvas.width = width;
    beforeCanvas.height = height;
    const beforeCtx = beforeCanvas.getContext('2d');
    if (!beforeCtx) {
      renderCurrentSession();
      return;
    }
    beforeCtx.drawImage(canvas, 0, 0);

    const { header } = session.parsed;
    const decayMetrics = calculateDecay(header.viewCount, header.createdAt);

    // 2. 中間状態：新規追加された接触点だけ 45% 進んだセピア余韻フレーム
    const midCanvas = document.createElement('canvas');
    midCanvas.width = session.decoded.width;
    midCanvas.height = session.decoded.height;
    renderFilmToCanvas(midCanvas, session.decoded, {
      decay: decayMetrics.decay,
      seed: header.seed,
      viewCount: header.viewCount,
      touchMarks: session.touchMarks,
      newTouchStartIndex,
      newTouchIntensityScale: 0.45,
    });

    // 3. 最終状態：時間が進み切ったフル解像度の定着フレーム
    const afterCanvas = document.createElement('canvas');
    afterCanvas.width = session.decoded.width;
    afterCanvas.height = session.decoded.height;
    renderFilmToCanvas(afterCanvas, session.decoded, {
      decay: decayMetrics.decay,
      seed: header.seed,
      viewCount: header.viewCount,
      touchMarks: session.touchMarks,
    });

    const startTime = performance.now();
    syncCanvasLockState();
    const basePxX = focusX * width;
    const basePxY = focusY * height;
    const baseScale = Math.max(1, Math.min(width, height) / 600);
    const motes = [
      { dx: -14 * baseScale, speedY: 22 * baseScale, rStart: 6 * baseScale, rEnd: 16 * baseScale, phase: 0 },
      { dx: 12 * baseScale, speedY: 28 * baseScale, rStart: 8 * baseScale, rEnd: 22 * baseScale, phase: 0.12 },
      { dx: 2 * baseScale, speedY: 16 * baseScale, rStart: 5 * baseScale, rEnd: 13 * baseScale, phase: 0.24 },
    ];

    let cancelled = false;
    let rafId = 0;

    activeTouchAnimationCancel = (): void => {
      cancelled = true;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const tick = (now: number): void => {
      if (cancelled || currentSession !== session) {
        return;
      }

      const rawT = Math.min(1, Math.max(0, (now - startTime) / durationMs));
      const split = 0.42;

      ctx.save();
      ctx.globalCompositeOperation = 'source-over';

      if (rawT <= split) {
        // 前半：色が抜けながらほのかなセピアの記憶へ遷移
        const localT = rawT / split;
        const eased = 1 - Math.pow(1 - localT, 2);
        ctx.globalAlpha = 1;
        ctx.drawImage(beforeCanvas, 0, 0, width, height);
        ctx.globalAlpha = eased;
        ctx.drawImage(midCanvas, 0, 0, width, height);
      } else {
        // 後半：ピントがほどけながら淡い光へ溶けて定着
        const localT = (rawT - split) / (1 - split);
        const eased = 1 - Math.pow(1 - localT, 2.5);
        ctx.globalAlpha = 1;
        ctx.drawImage(midCanvas, 0, 0, width, height);
        ctx.globalAlpha = eased;
        ctx.drawImage(afterCanvas, 0, 0, width, height);
      }

      // 触れた地点から上方向へわずかに漂い消える 3 つの小さな光の粒
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = 1;
      for (const mote of motes) {
        const localM = (rawT - mote.phase) / (1 - mote.phase);
        if (localM <= 0 || localM >= 1) {
          continue;
        }
        const alpha = Math.sin(localM * Math.PI) * 0.18;
        if (alpha <= 0.004) {
          continue;
        }
        const mx = basePxX + mote.dx * localM;
        const my = basePxY - mote.speedY * localM;
        const mr = mote.rStart + (mote.rEnd - mote.rStart) * localM;
        const grad = ctx.createRadialGradient(mx, my, mr * 0.1, mx, my, mr);
        grad.addColorStop(0, `rgba(255, 249, 238, ${alpha.toFixed(3)})`);
        grad.addColorStop(0.7, `rgba(255, 246, 228, ${(alpha * 0.55).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(255, 246, 228, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(mx, my, mr, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();

      if (rawT >= 1) {
        activeTouchAnimationCancel = null;
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.drawImage(afterCanvas, 0, 0, width, height);
        ctx.restore();
        syncCanvasLockState();
        return;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
  };

  const setBusy = (busy: boolean): void => {
    isProcessing = busy;
    openFileBtn.disabled = busy;
    emptyFrame.disabled = busy;
    mediaFileInput.disabled = busy;
    savePngBtn.disabled = busy || currentSession === null;
    saveFilmBtn.disabled = busy || currentSession === null;
  };

  /**
   * 現在のセッションの写真だけを画面中央の Canvas へ描画する。
   */
  const renderCurrentSession = (): void => {
    if (!currentSession) {
      canvas.hidden = true;
      emptyFrame.hidden = false;
      savePngBtn.disabled = true;
      saveFilmBtn.disabled = true;
      syncCanvasLockState();
      return;
    }

    const { header } = currentSession.parsed;
    const decayMetrics = calculateDecay(header.viewCount, header.createdAt);

    renderFilmToCanvas(canvas, currentSession.decoded, {
      decay: decayMetrics.decay,
      seed: header.seed,
      viewCount: header.viewCount,
      touchMarks: currentSession.touchMarks,
    });

    canvas.hidden = false;
    emptyFrame.hidden = true;
    savePngBtn.disabled = isProcessing;
    saveFilmBtn.disabled = isProcessing;
    syncCanvasLockState();
  };

  /**
   * セッションに対して直列化上書きを実行し、完了時に pendingOverwrite フラグを更新する。
   */
  const enqueueOverwriteForSession = async (
    session: FilmSessionState,
    bytes: Uint8Array
  ): Promise<boolean> => {
    if (session.handle === null) {
      return false;
    }
    const result = await fileWriter.enqueue(session.handle, bytes);
    if (currentSession === session) {
      session.pendingOverwrite = !result.overwritten;
    }
    return result.overwritten;
  };

  /**
   * 読み込んだ .film バイナリを検証・デコードし、台帳とヘッダーの最大値から閲覧回数を +1 して描画する。
   */
  const loadFilmBytes = async (
    fileName: string,
    bytes: Uint8Array,
    handle: FileSystemFileHandle | null
  ): Promise<void> => {
    clearError();
    setBusy(true);

    try {
      const parsed = decodeFilm(bytes);
      const decoded = await decodeFilmImageToImageData(parsed);

      // 元ファイル上書きがブロックされていた場合に備え、台帳とファイルヘッダーの大きい方を基準に +1 する
      const recordedCount = getRecordedViewCount(
        parsed.header.createdAt,
        parsed.header.seed
      );
      const nextCount = Math.min(
        MAX_UINT32,
        Math.max(parsed.header.viewCount, recordedCount) + 1
      );
      const updated = setFilmViewCount(bytes, nextCount);
      recordFilmViewCount(
        updated.header.createdAt,
        updated.header.seed,
        updated.header.viewCount
      );

      const recordedTouches = getRecordedTouchMarks(
        updated.header.createdAt,
        updated.header.seed
      );

      const nextSession: FilmSessionState = {
        baseName: sanitizeBaseName(fileName),
        bytes: updated.bytes,
        parsed: {
          header: updated.header,
          imageData: parsed.imageData,
        },
        decoded,
        handle,
        pendingOverwrite: false,
        touchMarks: recordedTouches,
      };

      cancelTouchAnimation();
      dragSession = null;
      fileWriter.clear();
      currentSession = nextSession;
      renderCurrentSession();

      if (handle !== null) {
        const overwritten = await enqueueOverwriteForSession(nextSession, updated.bytes);
        if (!overwritten && currentSession === nextSession) {
          nextSession.pendingOverwrite = true;
        }
      }
    } catch (error: unknown) {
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
        '対応していないファイル形式です。.film、JPEG、PNG、または WebP を選択してください。'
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

      recordFilmViewCount(
        converted.parsed.header.createdAt,
        converted.parsed.header.seed,
        converted.parsed.header.viewCount
      );

      cancelTouchAnimation();
      dragSession = null;
      fileWriter.clear();
      currentSession = {
        baseName: sanitizeBaseName(file.name),
        bytes: converted.bytes,
        parsed: converted.parsed,
        decoded,
        handle: null,
        pendingOverwrite: false,
        touchMarks: [],
      };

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
  const handleDroppedOrSelectedFile = async (
    file: File,
    handle: FileSystemFileHandle | null
  ): Promise<void> => {
    if (file.name.toLowerCase().endsWith('.film')) {
      try {
        const buffer = await file.arrayBuffer();
        await loadFilmBytes(file.name, new Uint8Array(buffer), handle);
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

  /**
   * ファイルを開く操作（File System Access API 対応時は統合ピッカー、非対応時は input[type=file]）。
   */
  const triggerOpenFile = (): void => {
    if (isProcessing) return;

    if (!hasFilePickerApi) {
      mediaFileInput.click();
      return;
    }

    void (async () => {
      try {
        const selected = await openMediaWithPicker();
        if (!selected) {
          return;
        }
        if (selected.kind === 'film') {
          await loadFilmBytes(
            selected.opened.name,
            selected.opened.bytes,
            selected.opened.handle
          );
        } else {
          await loadStandardImageFile(selected.file);
        }
      } catch (error: unknown) {
        showError(extractErrorMessage(error));
      }
    })();
  };

  // --- イベントリスナー登録 ---

  errorCloseBtn.addEventListener('click', () => {
    clearError();
  });

  openFileBtn.addEventListener('click', triggerOpenFile);
  emptyFrame.addEventListener('click', triggerOpenFile);

  mediaFileInput.addEventListener('change', () => {
    const file = mediaFileInput.files?.[0];
    mediaFileInput.value = '';
    if (!file || isProcessing) return;
    void handleDroppedOrSelectedFile(file, null);
  });

  // 画面全体でドラッグ＆ドロップを受け付ける
  const preventDragDefault = (event: DragEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  shell.addEventListener('dragenter', (event) => {
    preventDragDefault(event);
    viewerStage.classList.add('is-dragover');
  });

  shell.addEventListener('dragover', (event) => {
    preventDragDefault(event);
    viewerStage.classList.add('is-dragover');
  });

  shell.addEventListener('dragleave', (event) => {
    preventDragDefault(event);
    const related = event.relatedTarget;
    if (related instanceof Node && shell.contains(related)) {
      return;
    }
    viewerStage.classList.remove('is-dragover');
  });

  shell.addEventListener('drop', (event) => {
    preventDragDefault(event);
    viewerStage.classList.remove('is-dragover');
    if (isProcessing) return;

    // DataTransfer は非同期境界で失効するため、即座に抽出処理を開始する
    const extractionPromise = extractDroppedFilmInput(event.dataTransfer);
    void extractionPromise.then((extracted) => {
      if (!extracted) return;
      return handleDroppedOrSelectedFile(extracted.file, extracted.handle);
    });
  });

  // 写真への「触れる（クリック）」「そっとなぞる（ドラッグ）」操作（保存限界・寿命時はロック）
  canvas.addEventListener('pointerdown', (event: PointerEvent) => {
    if (!currentSession || isProcessing) return;
    if (isSessionTouchLocked(currentSession)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    clearError();
    cancelTouchAnimation();

    const point = getNormalizedCanvasPoint(event);
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // テスト環境等で setPointerCapture が使えない場合は無視
    }

    dragSession = {
      pointerId: event.pointerId,
      session: currentSession,
      startX: point.x,
      startY: point.y,
      lastX: point.x,
      lastY: point.y,
      isDragging: false,
      strokeMarks: [],
      workingImage: createWorkingFilmImage(currentSession.decoded, 720),
      lastPreviewTime: 0,
    };
  });

  canvas.addEventListener('pointermove', (event: PointerEvent) => {
    if (!dragSession || !currentSession) return;
    if (dragSession.session !== currentSession || event.pointerId !== dragSession.pointerId) {
      return;
    }

    const point = getNormalizedCanvasPoint(event);
    const { header } = currentSession.parsed;
    const distFromLast = Math.hypot(point.x - dragSession.lastX, point.y - dragSession.lastY);

    const strokeCap = Math.min(40, MAX_TOUCH_MARKS_PER_FILM - currentSession.touchMarks.length);
    if (strokeCap <= 0) {
      return;
    }

    if (!dragSession.isDragging) {
      const distFromStart = Math.hypot(point.x - dragSession.startX, point.y - dragSession.startY);
      if (distFromStart < 0.045) {
        return;
      }
      dragSession.isDragging = true;
      dragSession.strokeMarks.push({
        x: dragSession.startX,
        y: dragSession.startY,
        atView: header.viewCount,
      });
    } else if (distFromLast < 0.045) {
      return;
    }

    if (dragSession.strokeMarks.length < strokeCap) {
      dragSession.strokeMarks.push({
        x: point.x,
        y: point.y,
        atView: header.viewCount,
      });
      dragSession.lastX = point.x;
      dragSession.lastY = point.y;
    }

    const now = performance.now();
    if (now - dragSession.lastPreviewTime >= 45) {
      dragSession.lastPreviewTime = now;
      const decayMetrics = calculateDecay(header.viewCount, header.createdAt);
      renderFilmToCanvas(canvas, dragSession.workingImage, {
        decay: decayMetrics.decay,
        seed: header.seed,
        viewCount: header.viewCount,
        touchMarks: [...currentSession.touchMarks, ...dragSession.strokeMarks],
      });
    }
  });

  const finishPointerInteraction = (event: PointerEvent, cancelled: boolean): void => {
    if (!dragSession) return;
    if (event.pointerId !== dragSession.pointerId) return;

    const activeDrag = dragSession;
    dragSession = null;

    try {
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ポインターキャプチャ解放不可時は無視
    }

    if (!currentSession || activeDrag.session !== currentSession) {
      return;
    }

    if (cancelled) {
      renderCurrentSession();
      return;
    }

    try {
      const targetSession = currentSession;
      const { header } = targetSession.parsed;

      const prevLength = targetSession.touchMarks.length;

      if (activeDrag.isDragging && activeDrag.strokeMarks.length > 0) {
        const nextTouchMarks = recordFilmTouchMarks(
          header.createdAt,
          header.seed,
          activeDrag.strokeMarks
        );
        targetSession.touchMarks = nextTouchMarks;
        if (nextTouchMarks.length > prevLength) {
          const addedCount = nextTouchMarks.length - prevLength;
          const lastAdded = nextTouchMarks[nextTouchMarks.length - 1];
          animateTouchSettle(
            targetSession,
            nextTouchMarks.length - addedCount,
            lastAdded.x,
            lastAdded.y,
            750
          );
        } else {
          renderCurrentSession();
        }
      } else {
        const nextTouchMarks = recordFilmTouchMarks(header.createdAt, header.seed, [
          {
            x: activeDrag.startX,
            y: activeDrag.startY,
            atView: header.viewCount,
          },
        ]);
        targetSession.touchMarks = nextTouchMarks;
        if (nextTouchMarks.length > prevLength) {
          animateTouchSettle(
            targetSession,
            prevLength,
            activeDrag.startX,
            activeDrag.startY,
            1350
          );
        } else {
          renderCurrentSession();
        }
      }
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    }
  };

  canvas.addEventListener('pointerup', (event: PointerEvent) => {
    finishPointerInteraction(event, false);
  });

  canvas.addEventListener('pointercancel', (event: PointerEvent) => {
    finishPointerInteraction(event, true);
  });

  // launchQueue 等で起動直後の上書きが拒否されていた場合、画面操作時に静かに再試行する
  shell.addEventListener('click', () => {
    if (!currentSession || !currentSession.pendingOverwrite || !currentSession.handle) {
      return;
    }
    void enqueueOverwriteForSession(currentSession, currentSession.bytes);
  });

  // 保存ボタン：現在の .film バイナリをダウンロード
  saveFilmBtn.addEventListener('click', () => {
    if (!currentSession || isProcessing) return;
    clearError();

    try {
      const filmBlob = new Blob([new Uint8Array(currentSession.bytes)], {
        type: 'application/octet-stream',
      });
      downloadBlob(filmBlob, `${currentSession.baseName}.film`);
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    }
  });

  // PNG保存ボタン：現在の経年劣化状態でフル解像度レンダリングした PNG をダウンロード
  savePngBtn.addEventListener('click', () => {
    if (!currentSession || isProcessing) return;
    clearError();
    setBusy(true);

    const session = currentSession;
    void (async () => {
      try {
        const { header } = session.parsed;
        const decayMetrics = calculateDecay(header.viewCount, header.createdAt);

        // アニメーション途中の余韻やドラッグプレビューを含めず、定着済みのフル解像度状態を書き出す
        const exportCanvas = document.createElement('canvas');
        exportCanvas.width = session.decoded.width;
        exportCanvas.height = session.decoded.height;
        renderFilmToCanvas(exportCanvas, session.decoded, {
          decay: decayMetrics.decay,
          seed: header.seed,
          viewCount: header.viewCount,
          touchMarks: session.touchMarks,
        });

        const pngBlob = await canvasToPngBlob(exportCanvas);
        downloadBlob(pngBlob, `${session.baseName}.png`);
      } catch (error: unknown) {
        showError(extractErrorMessage(error));
      } finally {
        setBusy(false);
      }
    })();
  });

  // OS のファイル関連付け（ダブルクリック起動）からの読み込みにも対応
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
