import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// 在 Node 中测试浏览器端提取逻辑：把 pdfjs-dist 指向 legacy 构建（Node 可用）。
export default defineConfig({
  resolve: {
    alias: [
      { find: /^pdfjs-dist$/, replacement: fileURLToPath(new URL('./node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url)) },
    ],
  },
  test: {
    include: ['web/test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60000,
  },
});
