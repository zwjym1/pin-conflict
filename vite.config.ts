import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // esp32Analyzer 仅在 Node 侧 loadPresetPayload 中读取文件；浏览器端直接 import JSON，
      // 这里用空实现替换 Node 内置模块，避免改动已完成的内核代码。
      'node:fs': path.resolve(root, 'src/ui/shims/node-fs.ts'),
      'node:url': path.resolve(root, 'src/ui/shims/node-url.ts'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
