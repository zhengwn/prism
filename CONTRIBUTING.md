# 参与 Prism 开发 · Contributing

欢迎使用中文或英文。请先阅读[产品定位](docs/PRODUCT.md)和[路线图](docs/ROADMAP.md)。安全问题请走[私密报告流程](SECURITY.md)。

Issues and pull requests are welcome in Chinese or English. For a feature, describe the task and what the user should be able to verify. For a bug, include the build, operating system, steps, expected result and actual result. Use synthetic examples.

## 本地环境 · Setup

Follow the [Chinese](README.md#quick-start) or [English](README.en.md#run-from-source) setup. Start a focused branch from `main`. Use a separate test profile for integration work. The default profile may contain real subscriptions and credentials. Never commit local databases, profiles, backups, provider keys, tokens, personal paths or raw logs.

从 `main` 创建独立分支，一次 PR 处理一个问题。开发构建可能升级数据库。原生密钥库的路径与测试数据目录不一定相同，密钥测试请用[隔离探针](scripts/native_smoke.py)。不要让自动化测试读取真实钥匙串。

## 复验 · Verification

Run the relevant checks from the repository root after installing dependencies.

| Area | Commands |
| --- | --- |
| Python | `uv run --project python --locked ruff check python` and `uv run --project python --locked pytest -q python/tests` |
| Desktop UI | `npm run lint`, `npm test`, `npm run build` |
| Rust | `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` and `cargo test --manifest-path src-tauri/Cargo.toml --locked` |
| Browser | Install Chromium with `npx playwright install chromium`, then run `npm run test:e2e`. These tests use a simulated Sidecar. |
| Documentation and licenses | `npm run docs:check` and `npm run reference` |

For native changes, build the appropriate trial package, then run `npm run test:package` and `npm run test:native`. The latter opens an isolated desktop window and may request an OS notification. See [the trial guide](docs/TRIAL.md#开发者复验).

## 提交前 · Before opening a PR

- Include a regression test for fixes. Cover migrations, restores and permission boundaries when affected.
- Keep business logic in Python. Coordinate Pydantic and TypeScript fields. Keep Chinese and English strings, keyboard navigation and light/dark themes working. See [development conventions](AGENTS.md).
- Document new data flows, external recipients and configuration defaults. Review third-party license changes with dependency updates.
- Use a short Conventional Commits title. Explain what changed, how you tested it and what remains untested. Redact screenshots.
- Only submit work you have the right to share under [GPL-3.0-or-later](LICENSE). Keep third-party credits and license files intact.
