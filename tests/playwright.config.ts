import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  outputDir: '../node_modules/.cache/prism/playwright',
  testMatch: '**/*.spec.ts',
  use: { browserName: 'chromium', locale: 'zh-CN', colorScheme: 'light' },
});
