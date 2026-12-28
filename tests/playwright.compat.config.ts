import { defineConfig } from '@playwright/test';
import base from './playwright.config.js';

// The HTTPS certificate pin test in oauth.spec.ts launches Chromium
// explicitly. Install it alongside these browsers for a complete run.
export default defineConfig(base, {
  outputDir: '../node_modules/.cache/prism/playwright-compat',
  projects: [
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
});
