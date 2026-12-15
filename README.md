# .film Lab

ブラウザ完結型の「経年劣化するデジタルフィルム」実験アプリケーションです。  
JPEG / PNG / WebP 画像を独自バイナリ形式 `.film` に変換し、閲覧回数と経過日数に応じてトイカメラ風の質感・色褪せ・黄ばみ・粒子ノイズ・光漏れ・フィルム傷が進行する様子を体験できます。

すべての処理はブラウザ内（クライアントサイド）で完結し、画像データが外部サーバーへ送信されることはありません。

---

## 主な機能

- **通常画像 → `.film` 変換**
  - JPEG / PNG / WebP のドラッグ＆ドロップおよびファイル選択に対応
  - 長辺最大 `1400px` へのアスペクト比維持リサイズ（1400px 以下は非拡大）
  - 透過 PNG の背景黒化を防ぐ白背景（`#FFFFFF`）塗りつぶし後に JPEG（品質 `0.85`）化
- **トイカメラ＆4種の劇的崩壊アーキタイプ**
  - 常時適用: 周辺減光（対角線基準の放射グラデーション）、トイカメラ風の軽いコントラスト補正・暖色シフト
  - シード固有の崩壊アーキタイプ（4種をランダム割り当て）:
    1. **燃え尽き侵食（`burn-erosion`）**: 画面端や火種からギザギザした焼け焦げ・赤熱縁が広がり、炭と灰へ燃え落ちる
    2. **重力メルト（`gravity-melt`）**: 絵具が重力で下方向へ垂れ下がりながら縦筋に溶け混ざる
    3. **記憶の残像（`memory-ghost`）**: 色と面が闇や霧へ沈み、輪郭線だけが銀塩スケッチのように浮かび上がって霧散する
    4. **コマズレ崩壊（`film-slip`）**: 多重露光・RGB版画ズレ・水平帯の引き裂きと 35mm コマ境界がズレ込んで崩壊する
  - **閲覧制限（1回目は無劣化、2回目から劣化し10回目で限界）**: 1回目の閲覧は劣化なし（`0%`）で表示され、2回目から劣化が始まり **10 回目** で完全崩壊（`decay = 1.0`）に達して見えなくなります
- **極ミニマルな写真ビューア体験**
  - 画面には「開く」「保存」ボタンと写真のみを表示し、閲覧回数・残り回数・劣化ゲージ等の数値や操作パネルを排した純粋な閲覧画面
  - 写真をクリックするたびに閲覧回数が `+1` 進行し、静かに劣化が深まります（`FileSystemFileHandle` 保持時は元ファイルも静かに上書き、手動で「保存」も可能）
  - 画像デコード成功を確認した上でヘッダーのみ非破壊更新（画像本体バイナリは再圧縮せずそのまま保持）

---

## `.film` バイナリフォーマット仕様

`.film` ファイルは **先頭 32 バイトの固定長ヘッダー（ビッグエンディアン）＋ 可変長の画像本体バイナリ** で構成されます。

| オフセット | サイズ | 型 / エンコード | フィールド | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| `0..7` | 8 B | ASCII | `magic` | マジックナンバー固定値 `"FILM0001"` |
| `8..15` | 8 B | `BigUint64` (BE) | `createdAt` | 作成日時 UNIX タイムスタンプ（ミリ秒、`BigInt(Math.floor(createdAt))`） |
| `16..19` | 4 B | `Uint32` (BE) | `viewCount` | 累計閲覧回数（初期値 `0`、上限 `0xFFFFFFFF`） |
| `20..23` | 4 B | `Uint32` (BE) | `seed` | ランダムシード（32bit 符号なし整数） |
| `24` | 1 B | `Uint8` | `mimeCode` | 内部 MIME コード（`1`: `image/jpeg`, `2`: `image/png`, `3`: `image/webp`） |
| `25..31` | 7 B | `Uint8[7]` | 予約領域 | `0` 埋め |
| `32..末尾` | 可変 | `Uint8Array` | `imageData` | 画像本体バイナリ（1バイト以上） |

### 経年劣化モデル

```text
elapsedDays  = Math.max(0, (nowMs - createdAtMs) / 86_400_000)
decay        = viewCount <= 1
  ? 0
  : Math.min(1.0, (viewCount - 1) * (1 / 9) + elapsedDays * 0.015)
decayPercent = Math.round(decay * 100)
```

---

## セットアップ・起動・テスト・ビルド手順

### 前提環境

- Node.js（推奨: v20 以上）
- npm

### 1. 依存パッケージのインストール

ランタイム外部依存はゼロ（開発依存のみ Vite / TypeScript / Vitest / ESLint）です。

```bash
npm install
```

### 2. 開発サーバーの起動

```bash
npm run dev
```

### 3. 各種チェック・テスト

```bash
# ユニットテストの実行（Vitest）
npm test

# TypeScript 型チェック
npm run typecheck

# ESLint 静的解析
npm run lint
```

### 4. 本番ビルド・プレビュー

```bash
# 型チェック + Vite 本番ビルド（dist/ へ出力）
npm run build

# ビルド結果のローカルプレビュー
npm run preview
```

---

## ブラウザ対応とフォールバック仕様

| 環境 / 読み込み方法 | 挙動 |
| :--- | :--- |
| **PC Chrome / Edge**<br>（「開く」ボタン / File System Access API `showOpenFilePicker`） | `.film` 読み込みおよび画像デコード成功後、取得した `FileSystemFileHandle` に対してヘッダーの閲覧回数（`+1`）を静かに上書き保存します。 |
| **権限拒否・読み取り専用ファイル・OS/ブラウザ制限時** | 例外を安全に捕捉してクラッシュを防ぎ、そのまま閲覧を継続できます。更新済みファイルは「保存」ボタンから手動ダウンロードできます。 |
| **非対応ブラウザ（Firefox / Safari 等）・D&D / `<input type="file">`** | 変換・閲覧・クリック劣化・ダウンロード保存がすべて同様に動作します。更新後の `.film` を手元に残したい場合は「保存」ボタンを使用します。 |

---

## エクスプローラーから `.film` をダブルクリックで開く（PWA インストール）

`.film Lab` は PWA（File Handling API: `file_handlers` / `launchQueue`）に対応しています。

1. PC 版 **Google Chrome** または **Microsoft Edge** で `.film Lab`（HTTPS または `localhost`）を開きます。
2. ブラウザのアドレスバー右端のインストールアイコン（またはブラウザメニューの「アプリとしてインストール」）からアプリをインストールします。
3. インストール時に Windows へ `.film` 拡張子が自動関連付けされるため、エクスプローラーで `.film` ファイルをダブルクリックするだけで `.film Lab` が直接起動し、画像描画と閲覧回数の自動更新が行われます。

---

## GitHub Pages での公開手順

本リポジトリには [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) が同梱されています。

1. GitHub リポジトリの **Settings** → **Pages** を開きます。
2. **Build and deployment** の **Source** を **GitHub Actions** に変更します。
3. `main` ブランチへプッシュすると自動でビルド・公開され、公開 URL からそのまま PWA インストールできます。

---

## Windows エクスプローラーで `.film` に専用アイコンを表示する

[`windows/`](windows/) ディレクトリに、専用の 35mm フィルムアイコン（[`windows/film-file.ico`](windows/film-file.ico)）と登録／解除スクリプトを同梱しています。

- **アイコンを登録する**: [`windows/register-icon.bat`](windows/register-icon.bat) をダブルクリックします（管理者権限不要・ユーザー単位 `HKCU` のみに設定し、PWA のダブルクリック起動設定も維持します）。
- **元に戻す（解除する）**: [`windows/unregister-icon.bat`](windows/unregister-icon.bat) をダブルクリックします。
