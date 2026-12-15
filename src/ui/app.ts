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
  decodeFilmImageToImageData,
  renderFilmToCanvas,
  type DecodedFilmImage,
} from '../core/renderer';
import {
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
  recordFilmTouchMark,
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

  rootElement.replaceChildren();

  const shell = createElement('div', 'app-shell');

  // --- 上部ミニマルバー（ロゴ＋「開く」「保存」のみ） ---
  const topBar = createElement('header', 'top-bar');
  const brandMark = createElement('span', 'brand-mark', '.film');
  const barActions = createElement('div', 'bar-actions');

  const openFileBtn = createElement('button', 'btn', '開く');
  openFileBtn.type = 'button';
  openFileBtn.id = 'open-file-btn';

  const saveFilmBtn = createElement('button', 'btn btn-primary', '保存');
  saveFilmBtn.type = 'button';
  saveFilmBtn.id = 'save-film-btn';
  saveFilmBtn.disabled = true;

  const mediaFileInput = document.createElement('input');
  mediaFileInput.type = 'file';
  mediaFileInput.accept = '.film,image/jpeg,image/png,image/webp';
  mediaFileInput.id = 'media-file-input';
  mediaFileInput.className = 'sr-only';

  barActions.append(openFileBtn, saveFilmBtn, mediaFileInput);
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

  const setBusy = (busy: boolean): void => {
    isProcessing = busy;
    openFileBtn.disabled = busy;
    emptyFrame.disabled = busy;
    mediaFileInput.disabled = busy;
    saveFilmBtn.disabled = busy || currentSession === null;
  };

  /**
   * 現在のセッションの写真だけを画面中央の Canvas へ描画する。
   */
  const renderCurrentSession = (): void => {
    if (!currentSession) {
      canvas.hidden = true;
      emptyFrame.hidden = false;
      saveFilmBtn.disabled = true;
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
    saveFilmBtn.disabled = isProcessing;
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

  // 写真をクリックするたびに触れた座標を記録し、劣化を +1 進行させる（台帳更新＋直列上書き）
  canvas.addEventListener('click', (event: MouseEvent) => {
    if (!currentSession || isProcessing) return;
    clearError();

    try {
      const targetSession = currentSession;
      const { header } = targetSession.parsed;
      const rect = canvas.getBoundingClientRect();
      const normX =
        rect.width > 0
          ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
          : 0.5;
      const normY =
        rect.height > 0
          ? Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
          : 0.5;

      const recordedCount = getRecordedViewCount(header.createdAt, header.seed);
      // 通常画像変換直後（0回＝すでに1回目を表示中）のクリックでは 2回目から劣化を開始させる
      const baseCount = Math.max(header.viewCount, recordedCount, 1);
      const nextCount = Math.min(MAX_UINT32, baseCount + 1);
      const updated = setFilmViewCount(targetSession.bytes, nextCount);
      recordFilmViewCount(
        updated.header.createdAt,
        updated.header.seed,
        updated.header.viewCount
      );
      const nextTouchMarks = recordFilmTouchMark(
        updated.header.createdAt,
        updated.header.seed,
        normX,
        normY,
        updated.header.viewCount
      );

      targetSession.bytes = updated.bytes;
      targetSession.parsed = {
        header: updated.header,
        imageData: targetSession.parsed.imageData,
      };
      targetSession.touchMarks = nextTouchMarks;

      renderCurrentSession();

      if (targetSession.handle !== null) {
        void enqueueOverwriteForSession(targetSession, updated.bytes);
      }
    } catch (error: unknown) {
      showError(extractErrorMessage(error));
    }
  });

  // launchQueue 等で起動直後の上書きが拒否されていた場合、画面操作時に静かに再試行する
  shell.addEventListener('click', (event) => {
    if (!currentSession || !currentSession.pendingOverwrite || !currentSession.handle) {
      return;
    }
    if (event.target === canvas) {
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
