/**
 * File Access / File Handling API ユーティリティのユニットテスト。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canvasToPngBlob,
  registerFilmLaunchConsumer,
  sanitizeBaseName,
  type FilmLaunchParams,
  type OpenedFilmFile,
} from '../src/io/fileAccess';

describe('sanitizeBaseName', () => {
  it('通常のファイル名から拡張子を除去する', () => {
    expect(sanitizeBaseName('sample_photo.film')).toBe('sample_photo');
    expect(sanitizeBaseName('holiday.2026.png')).toBe('holiday.2026');
  });

  it('パス区切りや危険記号・制御文字を取り除く', () => {
    expect(sanitizeBaseName('C:\\Users\\test\\bad:name*?.film')).toBe('bad_name__');
    expect(sanitizeBaseName('/tmp/dir/hello\x00world.png')).toBe('helloworld');
  });

  it('空文字やドットのみのファイル名は untitled にフォールバックする', () => {
    expect(sanitizeBaseName('')).toBe('untitled');
    expect(sanitizeBaseName('...')).toBe('untitled');
    expect(sanitizeBaseName('..')).toBe('untitled');
  });
});

describe('registerFilmLaunchConsumer', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('launchQueue 非対応環境では false を返す', () => {
    globalThis.window = {} as Window & typeof globalThis;
    const onFileOpened = vi.fn();

    const registered = registerFilmLaunchConsumer(onFileOpened);
    expect(registered).toBe(false);
    expect(onFileOpened).not.toHaveBeenCalled();
  });

  it('launchQueue 経由で渡された .film ファイルハンドルを読み込みコールバックへ渡す', async () => {
    const holder: { consumer: ((params: FilmLaunchParams) => void) | null } = {
      consumer: null,
    };
    globalThis.window = {
      launchQueue: {
        setConsumer: (consumer: (params: FilmLaunchParams) => void): void => {
          holder.consumer = consumer;
        },
      },
    } as unknown as Window & typeof globalThis;

    const sampleBytes = new Uint8Array([0x46, 0x49, 0x4c, 0x4d]);
    const mockHandle = {
      kind: 'file',
      name: 'opened.film',
      getFile: vi.fn().mockResolvedValue({
        name: 'opened.film',
        arrayBuffer: vi.fn().mockResolvedValue(sampleBytes.buffer),
      }),
    } as unknown as FileSystemFileHandle;

    const resultHolder: { opened: OpenedFilmFile | null } = { opened: null };
    const onFileOpened = vi.fn((opened: OpenedFilmFile) => {
      resultHolder.opened = opened;
    });
    const onError = vi.fn();

    const registered = registerFilmLaunchConsumer(onFileOpened, onError);
    expect(registered).toBe(true);
    expect(holder.consumer).not.toBeNull();

    holder.consumer?.({ files: [mockHandle] });
    await vi.waitFor(() => {
      expect(onFileOpened).toHaveBeenCalledTimes(1);
    });

    expect(resultHolder.opened).not.toBeNull();
    expect(resultHolder.opened?.name).toBe('opened.film');
    expect(resultHolder.opened?.bytes).toEqual(sampleBytes);
    expect(resultHolder.opened?.handle).toBe(mockHandle);
    expect(onError).not.toHaveBeenCalled();
  });

  it('files が空配列の場合はコールバックを呼ばない', () => {
    const holder: { consumer: ((params: FilmLaunchParams) => void) | null } = {
      consumer: null,
    };
    globalThis.window = {
      launchQueue: {
        setConsumer: (consumer: (params: FilmLaunchParams) => void): void => {
          holder.consumer = consumer;
        },
      },
    } as unknown as Window & typeof globalThis;

    const onFileOpened = vi.fn();
    registerFilmLaunchConsumer(onFileOpened);
    holder.consumer?.({ files: [] });

    expect(onFileOpened).not.toHaveBeenCalled();
  });

  it('ファイル読み込み失敗時は例外を捕捉して onError に通知する', async () => {
    const holder: { consumer: ((params: FilmLaunchParams) => void) | null } = {
      consumer: null,
    };
    globalThis.window = {
      launchQueue: {
        setConsumer: (consumer: (params: FilmLaunchParams) => void): void => {
          holder.consumer = consumer;
        },
      },
    } as unknown as Window & typeof globalThis;

    const readError = new Error('permission denied');
    const mockHandle = {
      kind: 'file',
      name: 'broken.film',
      getFile: vi.fn().mockRejectedValue(readError),
    } as unknown as FileSystemFileHandle;

    const onFileOpened = vi.fn();
    const onError = vi.fn();

    registerFilmLaunchConsumer(onFileOpened, onError);
    holder.consumer?.({ files: [mockHandle] });

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });

    expect(onFileOpened).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(readError);
  });
});

describe('canvasToPngBlob', () => {
  it('canvas.toBlob が生成した PNG Blob で解決し、image/png を指定する', async () => {
    const expectedBlob = new Blob(['png-bytes'], { type: 'image/png' });
    const toBlob = vi.fn((callback: BlobCallback, _type?: string) => {
      callback(expectedBlob);
    });
    const fakeCanvas = { toBlob } as unknown as HTMLCanvasElement;

    const result = await canvasToPngBlob(fakeCanvas);
    expect(result).toBe(expectedBlob);
    expect(toBlob).toHaveBeenCalledTimes(1);
    expect(toBlob.mock.calls[0]?.[1]).toBe('image/png');
  });

  it('canvas.toBlob が null を返した場合は reject する', async () => {
    const toBlob = vi.fn((callback: BlobCallback) => {
      callback(null);
    });
    const fakeCanvas = { toBlob } as unknown as HTMLCanvasElement;

    await expect(canvasToPngBlob(fakeCanvas)).rejects.toThrow(
      'PNG 画像の生成に失敗しました。'
    );
  });

  it('canvas.toBlob が同期的に例外を投げた場合は reject する', async () => {
    const toBlob = vi.fn(() => {
      throw new Error('canvas tainted');
    });
    const fakeCanvas = { toBlob } as unknown as HTMLCanvasElement;

    await expect(canvasToPngBlob(fakeCanvas)).rejects.toThrow('canvas tainted');
  });
});
