# Prism browser tests

Run from the repository root with Node.js 22 or later. Playwright is already a development dependency.

```sh
npm ci
npx playwright install chromium
npm run test:e2e
```

Use `npm run test:e2e:ui` for interactive debugging. To run just the startup tests, use `npm run test:e2e -- e2e/startup.spec.ts`. The [configuration](../playwright.config.ts) starts Vite on port 1420 and may reuse an existing server locally. Tests default to English and select Chinese or dark mode in specific scenarios.

## Coverage

- [Startup and layout](startup.spec.ts) covers delayed connection, retry, recovery, filters and the reading pane.
- [Product flows](smoke.spec.ts) covers partial sync and retry, background tasks, subscriptions, search, backup preview, briefs, evidence, knowledge units, revision recovery and corrections from the answer view.
- [Sidecar fixtures](mock-sidecar.ts) intercept the local API. Keep response fields and query parameters consistent with [the HTTP contract](../docs/ARCHITECTURE.md#api-契约). Use synthetic text, URLs and identifiers. Add a matching Python test when changing a response contract.

## Separate native checks

Chromium renders the real React UI with simulated HTTP responses. The suite does not start the Python backend or exercise desktop IPC, native notifications or the keystore.

After building the appropriate platform package, use `npm run test:package` for the frozen runtime and `npm run test:native` for the isolated debug shell and [WebView probe](../src-tauri/tests/native/probe.js). The latter requests a local test notification. Follow the [trial guide](../docs/TRIAL.md#开发者复验) for isolation and [acceptance records](../docs/ACCEPTANCE.md) for verified platforms.

## README 截图

[双语知识库测试](library.spec.ts)使用模拟数据，检查从结论定位引文、查看项目记录和手动加载视频。需要更新截图时，在仓库根目录运行 `PRISM_SCREENSHOTS=1 npm run test:e2e -- e2e/library.spec.ts`。PowerShell 可先设置 `$env:PRISM_SCREENSHOTS="1"`。普通测试不会写入文档图片。提交前核对四张图的版本、布局和隐私。
