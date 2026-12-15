/**
 * `.film` フォーマットヘッダーに格納する内部MIMEコード。
 * - `1`: image/jpeg
 * - `2`: image/png
 * - `3`: image/webp
 */
export type FilmMimeCode = 1 | 2 | 3;

/**
 * `.film` フォーマットがサポートする画像MIMEタイプ。
 */
export type FilmMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

/**
 * `.film` バイナリの先頭32バイト固定ヘッダーをデコードした構造体。
 */
export interface FilmHeader {
  /** マジックナンバー（固定値 `"FILM0001"`） */
  magic: string;
  /** 作成日時（UNIXタイムスタンプ・ミリ秒） */
  createdAt: number;
  /** 累計閲覧回数（0以上の32bit符号なし整数） */
  viewCount: number;
  /** トイカメラ効果および劣化パターンの決定性シード値（32bit符号なし整数） */
  seed: number;
  /** 内部MIMEコード（1〜3） */
  mimeCode: FilmMimeCode;
  /** 内部MIMEコードに対応するMIMEタイプ文字列 */
  mimeType: FilmMimeType;
}

/**
 * デコード済み `.film` ファイルのヘッダーと画像本体バイナリの組。
 */
export interface ParsedFilm {
  /** 解析済み32バイトヘッダー情報 */
  header: FilmHeader;
  /** ヘッダー以降（オフセット32以降）の画像本体バイナリ */
  imageData: Uint8Array;
}

/**
 * `.film` バイナリをエンコードする際の入力オプション。
 */
export interface EncodeFilmOptions {
  /** 作成日時（UNIXタイムスタンプ・ミリ秒、省略時は現在時刻） */
  createdAt?: number;
  /** 初期閲覧回数（省略時は `0`） */
  viewCount?: number;
  /** 決定性ランダムシード（省略時は自動生成値またはデフォルト値） */
  seed?: number;
  /** 画像本体の内部MIMEコード */
  mimeCode: FilmMimeCode;
  /** 画像本体のバイナリデータ（1バイト以上） */
  imageData: Uint8Array;
}

/**
 * `.film` フォーマットのエンコード／デコード時に発生するエラー種別コード。
 */
export type FilmFormatErrorCode =
  | 'TOO_SHORT'
  | 'EMPTY_IMAGE_BODY'
  | 'INVALID_MAGIC'
  | 'UNSUPPORTED_MIME'
  | 'INVALID_TIMESTAMP'
  | 'ENCODE_ERROR';

/**
 * 経過日数と閲覧回数から算出されたフィルム経年劣化メトリクス。
 */
export interface DecayMetrics {
  /** 作成日時からの経過日数（負値にならないよう0以上にクランプ） */
  elapsedDays: number;
  /** 正規化された劣化度（0.0 〜 1.0） */
  decay: number;
  /** 画面表示用の劣化率パーセンテージ（0 〜 100 の整数） */
  decayPercent: number;
}
