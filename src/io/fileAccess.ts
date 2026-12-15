/**
 * File System Access API 連携およびブラウザファイル入出力ユーティリティ。
 * 未対応環境でも安全にフォールバックできるよう型定義と例外処理を内包する。
 */

/** 読み込まれた .film ファイルの情報 */
export interface OpenedFilmFile {
  name: string;
  bytes: Uint8Array;
  handle: FileSystemFileHandle | null;
}

/** 統合ファイルピッカーで読み込まれたメディア情報 */
export type OpenedMediaFile =
  | { kind: 'film'; opened: OpenedFilmFile }
  | { kind: 'image'; file: File };

/** 元ファイルへの上書き結果 */
export interface OverwriteResult {
  overwritten: boolean;
  reason?: string;
}

/** showOpenFilePicker のフィルタ定義 */
export interface FilmFilePickerAcceptType {
  description?: string;
  accept: Record<string, string[]>;
}

/** showOpenFilePicker のオプション型 */
export interface FilmOpenFilePickerOptions {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: FilmFilePickerAcceptType[];
}

/** File Handling API の LaunchParams 型 */
export interface FilmLaunchParams {
  files?: readonly FileSystemHandle[];
}

/** File Handling API の LaunchQueue 型 */
export interface FilmLaunchQueue {
  setConsumer: (consumer: (launchParams: FilmLaunchParams) => void) => void;
}

declare global {
  interface Window {
    showOpenFilePicker?: (options?: FilmOpenFilePickerOptions) => Promise<FileSystemFileHandle[]>;
    launchQueue?: FilmLaunchQueue;
  }
}

/**
 * 現在のブラウザが File System Access API（showOpenFilePicker）に対応しているか判定する。
 * @returns 対応している場合は true
 */
export function supportsFileSystemAccess(): boolean {
  return typeof window !== 'undefined' && 'showOpenFilePicker' in window && typeof window.showOpenFilePicker === 'function';
}

/**
 * 現在のブラウザが File Handling API（launchQueue）に対応しているか判定する。
 * @returns 対応している場合は true
 */
export function supportsLaunchQueue(): boolean {
  return (
    typeof window !== 'undefined' &&
    'launchQueue' in window &&
    typeof window.launchQueue?.setConsumer === 'function'
  );
}

/**
 * OS のファイル関連付け（ダブルクリック等）から渡された .film ファイルを受け取るコンシューマを登録する。
 * 読み込みやコールバック内の例外は捕捉し、onError へ通知してクラッシュを防止する。
 * @param onFileOpened ファイル読み込み完了時のコールバック
 * @param onError エラー発生時のコールバック
 * @returns launchQueue へ登録できた場合は true、非対応環境は false
 */
export function registerFilmLaunchConsumer(
  onFileOpened: (opened: OpenedFilmFile) => Promise<void> | void,
  onError?: (error: unknown) => void
): boolean {
  if (!supportsLaunchQueue() || !window.launchQueue) {
    return false;
  }

  window.launchQueue.setConsumer((launchParams: FilmLaunchParams) => {
    const handles = launchParams.files;
    if (!handles || handles.length === 0) {
      return;
    }

    const fileHandle = handles.find(
      (handle): handle is FileSystemFileHandle => handle.kind === 'file'
    );
    if (!fileHandle) {
      return;
    }

    void (async () => {
      try {
        const file = await fileHandle.getFile();
        const buffer = await file.arrayBuffer();
        await onFileOpened({
          name: file.name,
          bytes: new Uint8Array(buffer),
          handle: fileHandle,
        });
      } catch (error: unknown) {
        onError?.(error);
      }
    })();
  });

  return true;
}

/**
 * File System Access API を使って .film ファイルを選択して読み込む。
 * ユーザーが選択をキャンセルした場合（AbortError）は null を返す。
 * @returns 読み込んだファイル情報。キャンセル時は null
 */
export async function openFilmWithPicker(): Promise<OpenedFilmFile | null> {
  if (!supportsFileSystemAccess() || !window.showOpenFilePicker) {
    throw new Error('このブラウザは File System Access API に対応していません。');
  }

  try {
    const handles = await window.showOpenFilePicker({
      multiple: false,
      excludeAcceptAllOption: false,
      types: [
        {
          description: '.film デジタルフィルムファイル',
          accept: {
            'application/octet-stream': ['.film'],
          },
        },
      ],
    });

    const handle = handles[0];
    if (!handle) {
      return null;
    }

    const file = await handle.getFile();
    const buffer = await file.arrayBuffer();

    return {
      name: file.name,
      bytes: new Uint8Array(buffer),
      handle,
    };
  } catch (error: unknown) {
    // ユーザーによるキャンセル操作はエラーとして扱わない
    if (error instanceof DOMException && error.name === 'AbortError') {
      return null;
    }
    const detail = error instanceof Error ? error.message : '不明なエラー';
    throw new Error(`ファイルの読み込みに失敗しました: ${detail}`, { cause: error });
  }
}

/**
 * File System Access API を使って .film または通常画像（JPEG / PNG / WebP）を選択して読み込む。
 * ユーザーが選択をキャンセルした場合（AbortError）は null を返す。
 * @returns 読み込んだメディア情報。キャンセル時は null
 */
export async function openMediaWithPicker(): Promise<OpenedMediaFile | null> {
  if (!supportsFileSystemAccess() || !window.showOpenFilePicker) {
    throw new Error('このブラウザは File System Access API に対応していません。');
  }

  try {
    const handles = await window.showOpenFilePicker({
      multiple: false,
      excludeAcceptAllOption: false,
      types: [
        {
          description: '.film / 画像ファイル',
          accept: {
            'application/octet-stream': ['.film'],
            'image/jpeg': ['.jpg', '.jpeg'],
            'image/png': ['.png'],
            'image/webp': ['.webp'],
          },
        },
      ],
    });

    const handle = handles[0];
    if (!handle) {
      return null;
    }

    const file = await handle.getFile();
    if (file.name.toLowerCase().endsWith('.film')) {
      const buffer = await file.arrayBuffer();
      return {
        kind: 'film',
        opened: {
          name: file.name,
          bytes: new Uint8Array(buffer),
          handle,
        },
      };
    }

    return {
      kind: 'image',
      file,
    };
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return null;
    }
    const detail = error instanceof Error ? error.message : '不明なエラー';
    throw new Error(`ファイルの読み込みに失敗しました: ${detail}`, { cause: error });
  }
}

/**
 * FileSystemFileHandle を用いて元ファイルへ直接バイト列を上書き保存する。
 * 権限拒否・読み取り専用・その他すべての例外を捕捉し、クラッシュさせない。
 * @param handle 対象のファイルハンドル
 * @param bytes 書き込むバイナリデータ
 * @returns 上書き成否と失敗理由
 */
export async function overwriteFilmFile(
  handle: FileSystemFileHandle,
  bytes: Uint8Array
): Promise<OverwriteResult> {
  let writable: FileSystemWritableFileStream | null = null;

  try {
    if (typeof handle.createWritable !== 'function') {
      return {
        overwritten: false,
        reason: 'この環境ではファイルへの直接書き込み機能が利用できません。',
      };
    }

    writable = await handle.createWritable();
    // SharedArrayBuffer 由来の型不整合を避けるため標準 ArrayBuffer にコピーして書き込む
    const safeBytes = new Uint8Array(bytes);
    await writable.write(safeBytes);
    await writable.close();
    writable = null;

  return { overwritten: true };
  } catch (error: unknown) {
    if (writable && typeof writable.abort === 'function') {
      try {
        await writable.abort();
      } catch {
        // 中断処理の失敗は無視して元の失敗理由を優先する
      }
    }

    if (error instanceof DOMException) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
        return {
          overwritten: false,
          reason: 'ファイルへの書き込み権限が許可されませんでした。',
        };
      }
      if (error.name === 'NoModificationAllowedError' || error.name === 'InvalidStateError') {
        return {
          overwritten: false,
          reason: 'ファイルが読み取り専用、または他プロセスで使用中です。',
        };
      }
      return {
        overwritten: false,
        reason: `ファイル上書きに失敗しました（${error.name}）。`,
      };
    }

    return {
      overwritten: false,
      reason: error instanceof Error ? error.message : 'ファイル上書き中に予期しないエラーが発生しました。',
    };
  }
}

/** getAsFileSystemHandle を持つ DataTransferItem 拡張型 */
interface FileSystemDataTransferItem extends DataTransferItem {
  getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
}

/**
 * ドラッグ＆ドロップされた DataTransfer から File と（対応環境では）FileSystemFileHandle を抽出する。
 * DataTransfer は非同期境界で失効する場合があるため、フォールバック用の File 参照は同期的に確保する。
 * @param dataTransfer ドロップイベントの DataTransfer
 * @returns 抽出したファイルとハンドル。空の場合は null
 */
export async function extractDroppedFilmInput(
  dataTransfer: DataTransfer | null
): Promise<{ file: File; handle: FileSystemFileHandle | null } | null> {
  if (!dataTransfer) {
    return null;
  }

  const fallbackFile = dataTransfer.files?.[0] ?? null;
  const firstItem = dataTransfer.items?.[0] as FileSystemDataTransferItem | undefined;

  if (firstItem && typeof firstItem.getAsFileSystemHandle === 'function') {
    try {
      const handle = await firstItem.getAsFileSystemHandle();
      if (handle && handle.kind === 'file') {
        const fileHandle = handle as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        return { file, handle: fileHandle };
      }
    } catch {
      // ハンドル取得や読み込みに失敗した場合は同期取得済みの File へフォールバック
    }
  }

  if (fallbackFile) {
    return { file: fallbackFile, handle: null };
  }

  return null;
}

/** 直列化されたファイル書き込みキュー */
export interface SerializedFileWriter {
  enqueue: (handle: FileSystemFileHandle, bytes: Uint8Array) => Promise<OverwriteResult>;
  clear: () => void;
}

/**
 * 連続クリック時のファイルロック競合（NoModificationAllowedError）を防ぐため、
 * 上書き処理を直列化し、待機中の要求は常に最新の 1 件のみに統合して実行するライターを生成する。
 * @returns 直列化ファイルライター
 */
export function createSerializedFileWriter(): SerializedFileWriter {
  let isWriting = false;
  let pendingRequest: {
    handle: FileSystemFileHandle;
    bytes: Uint8Array;
    resolve: (result: OverwriteResult) => void;
  } | null = null;

  const flush = (): void => {
    if (isWriting || !pendingRequest) {
      return;
    }

    const current = pendingRequest;
    pendingRequest = null;
    isWriting = true;

    void overwriteFilmFile(current.handle, current.bytes)
      .then((result) => {
        current.resolve(result);
      })
      .catch((error: unknown) => {
        current.resolve({
          overwritten: false,
          reason: error instanceof Error ? error.message : '書き込み処理に失敗しました。',
        });
      })
      .finally(() => {
        isWriting = false;
        flush();
      });
  };

  return {
    enqueue: (handle: FileSystemFileHandle, bytes: Uint8Array): Promise<OverwriteResult> => {
      return new Promise<OverwriteResult>((resolve) => {
        if (pendingRequest) {
          pendingRequest.resolve({
            overwritten: false,
            reason: '後続の最新データに統合されました。',
          });
        }
        pendingRequest = { handle, bytes, resolve };
        flush();
      });
    },
    clear: (): void => {
      if (pendingRequest) {
        pendingRequest.resolve({
          overwritten: false,
          reason: '書き込みキューがクリアされました。',
        });
        pendingRequest = null;
      }
    },
  };
}

/**
 * ファイル名から拡張子や制御文字・危険な記号を取り除き、安全なベース名を生成する。
 * 空文字になった場合は 'untitled' にフォールバックする。
 * @param fileName 元のファイル名
 * @returns サニタイズ済みのベースファイル名
 */
export function sanitizeBaseName(fileName: string): string {
  // パス区切りが含まれる場合は末尾のファイル名のみ取り出す
  const rawName = fileName.split(/[/\\]/).pop() ?? '';

  // 制御文字（0x00-0x1F, 0x7F）を除去
  let cleaned = '';
  for (let i = 0; i < rawName.length; i += 1) {
    const code = rawName.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += rawName[i];
    }
  }

  // 末尾の拡張子を除去（先頭ドットのみのファイル名は除く）
  const lastDotIndex = cleaned.lastIndexOf('.');
  if (lastDotIndex > 0) {
    cleaned = cleaned.slice(0, lastDotIndex);
  }

  // OS・ファイルシステムで危険または不正な文字をアンダースコアに置換
  cleaned = cleaned
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return 'untitled';
  }

  // 極端に長いファイル名を制限
  return cleaned.slice(0, 120);
}

/**
 * Blob データを指定したファイル名でブラウザからダウンロードさせる。
 * ダウンロード発火後に必ず Object URL を解放する。
 * @param blob ダウンロード対象の Blob
 * @param fileName 保存ファイル名
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.style.display = 'none';

  try {
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    if (anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
    // ブラウザがダウンロード読み込みを開始する猶予を確保した上で解放する
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1000);
  }
}

/**
 * Canvas の描画内容を PNG 形式の Blob に変換する。
 * @param canvas 変換対象の Canvas 要素
 * @returns PNG 画像データの Blob
 */
export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        reject(new Error('PNG 画像の生成に失敗しました。'));
      }, 'image/png');
    } catch (error: unknown) {
      reject(
        error instanceof Error
          ? error
          : new Error('PNG 画像の生成に失敗しました。')
      );
    }
  });
}
