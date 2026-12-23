import { defineConfig } from 'vitest/config';

// 独立于 vite.config.ts：测试运行在 Node 环境，直接使用真实的 node:fs / node:url。
// E2E 用例由 Playwright 运行，排除出 Vitest 收集范围。
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**'],
  },
});
