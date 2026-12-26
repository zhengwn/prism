import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  use: { browserName: 'chromium', locale: 'zh-CN', colorScheme: 'light' },
});
