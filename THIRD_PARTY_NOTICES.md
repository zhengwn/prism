# Prism 第三方软件声明

Prism 自有代码采用 [GPL-3.0-or-later](LICENSE)。第三方组件的版权归各自权利人所有，保留上游许可、署名、免责声明和适用的例外条款。Prism 的项目许可证不替换这些条款。

[第三方许可与署名全文汇编](THIRD_PARTY_LICENSES.txt)按生态、包名和版本索引。查找包名后，用该行的文本编号搜索 `===== 编号 =====` 即可定位相应声明。同一文本只收录一次。每行末尾列出版本来源。多个许可选项和附加条款以对应版本的上游文件为准。

## 收录范围

| 范围 | 来源 | 收录内容 |
| --- | --- | --- |
| 前端 | `package-lock.json` | 非开发 npm 依赖，包括 React、Tauri JS API 和 Lucide |
| Python 服务 | `python/uv.lock` | 直接和传递依赖，包含开发工具、平台专用包及 PyInstaller |
| 桌面壳 | `src-tauri/Cargo.lock` | 外部 Rust 包，包含构建和其他目标平台的依赖 |
| Python 运行时 | CPython 3.13.13 | 本次 macOS 构建所用解释器的许可证及随附声明 |

清单覆盖多个平台和构建环节。具体安装包可能只包含其中一部分。系统组件、外部服务、用户连接的模型和 MCP 客户端、订阅内容不在此清单内。分发 Windows 安装包时还应核对 WebView2 安装程序和其他随附运行时的再分发条款。

## 需要单独说明的组件

- **[bilibili-api-python 17.4.1](https://pypi.org/project/bilibili-api-python/17.4.1/)**。上游项目由 Nemo2011 和其他贡献者维护，声明为 `GPL-3.0-or-later`。Prism 的 B 站抓取器直接调用该包，冻结脚本将其收录到 Sidecar。随附 [GNU GPL 第 3 版全文](LICENSE)。上游项目页另有学习、测试及避免滥用的使用提示。软件授权不授予平台访问权限或第三方内容版权。
- **[LiteLLM](https://github.com/BerriAI/litellm)**。保留 Berri AI 的许可文件及其对 `enterprise/` 目录的单独说明。不要将该目录一概标为 MIT。
- **[PyInstaller](https://pyinstaller.org/)**。汇编保留其 GPL 条款及构建、分发可执行文件的特殊例外。该例外不改变其他打包组件的许可。
- **[Lucide](https://lucide.dev/)**。保留 Lucide Contributors 与 Feather 作者 Cole Bemis 的署名和相关许可。
- **[objc2](https://github.com/madsmtm/objc2)**。不同 crate 的授权选择不同，汇编包含上游项目对 Apple SDK 派生绑定的说明。

## 文本来源与边界

汇编使用发行包自带的 LICENSE、COPYING、NOTICE 和版权文件，统一换行并合并相同文本。部分组件仅在上游项目根目录提供许可，已从相应上游补录，例如 `html-parse-stringify`、`sqlite-vec`、`dlopen2` 和 `webview2-com`。仅声明许可类型或提供多种许可选项的包，部分收录了适用的标准文本和作者信息。许可索引中的表达式沿用包元数据，部分为历史名称。

订阅解析采用 [feedparser 6.0.14](https://pypi.org/project/feedparser/6.0.14/)（BSD-2-Clause）及 [feedparser-sgmllib 2.1.0](https://pypi.org/project/feedparser-sgmllib/2.1.0/)（PSF-2.0）。后者源自 Python 2.7 的标准库模块，汇编收录了该维护版随附的 Python 历史、版权和许可文件。早期试用包使用不同依赖，应按各自版本核对。

分发二进制时，需按适用许可提供与该构建匹配的对应源码、构建与安装脚本、相关修改和第三方声明。发布者应核对实际打包内容、嵌入的原生库及各平台附加组件。清单中的链接用于标识来源，不能单独代替对应源码的交付。
