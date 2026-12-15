import { defineConfig } from 'vitest/config';

// Vite ビルド・開発サーバーおよび Vitest テストランナーの設定
export default defineConfig({
  base: './',
  build: {
    // Windows + 非ASCIIパス環境での Node.js v24 fs.rmSync / Vite emptyOutDir クラッシュ回避のため無効化する
    emptyOutDir: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
