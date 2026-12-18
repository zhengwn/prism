# Prism 1.0.0 安装与手动升级

1.0.0 正在开发，以下文件名为构建示例。仅使用本次构建实际生成的文件及其配套校验值。旧版 1.0.0-rc.7 的包保留原名，Windows 的 RC1 结果仅适用于当时的构建。

## 安装与校验

本轮未配置 Apple Developer ID 签名、公证、Windows 发行证书或签名更新服务。macOS 链接器的临时签名不代表发行者身份。没有自动更新功能。仅使用来自可信渠道的试用包，安装前核对同版本的 SHA-256。校验值用于检测损坏，无法单独证明来源。

在 macOS 上，将 DMG 与对应的 `.sha256` 文件放入同一目录，在该目录执行以下命令。

```sh
shasum -a 256 -c Prism_1.0.0_aarch64.dmg.sha256
hdiutil verify Prism_1.0.0_aarch64.dmg
```

确认校验通过后挂载 DMG，将 Prism 拖到「应用程序」再启动。若系统提示无法验证开发者，先核实来源，再决定是否在系统设置的「隐私与安全性」中允许本次打开。macOS 版将运行时放在应用包内，安装时请拖动完整的 Prism.app。首次启动可能需要等待系统检查。请勿同时启动第二个实例或另一个占用 8765 端口的服务。

Windows 构建完成后，可用 PowerShell 在下载目录校验。Windows 托管环境已验证临时安装，独立用户设备仍待验收。

```powershell
$file = 'Prism_1.0.0_x64-setup.exe'
$expected = ((Get-Content "$file.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 $file).Hash -ne $expected) {
  throw 'Prism checksum mismatch'
}
```

Windows 构建配置选用当前用户安装，并将 WebView2 离线安装程序包含在 NSIS 中。应用和 MCP 均使用内置运行时，无需再安装 Python、uv 或 Node.js。

## 手动升级与回退

当前源码使用数据库 v15 和备份 v8，可导入 v1 至 v7。旧程序无法导入 v8。v7 记录以首版导入，不含修订与建议。原项目连接升级后默认无建议权限。恢复任意备份后项目连接均需重新授权。v6 及更早备份没有 Agent 提交。v5 及更早备份不含私人记录，恢复会清除当前库中的私人记录及全部历史。恢复旧备份会替换现有数据，v4 保留知识单元但缺少修订和关联，v1 至 v3 无知识单元。请保留升级前的完整副本。

1. 在可用时先从「设置 → 本地备份」导出 JSON。v0.5.0 没有此功能，升级前尤其需要下一步的完整副本。
2. 退出 Prism，停止所有连接 Prism 的 MCP 客户端。确认 Sidecar 已退出后，将整个数据目录复制到受保护的位置，并保留旧安装包。默认目录是 macOS 的 `~/.prism` 或 Windows 的 `%USERPROFILE%\.prism`。若自定义了 `PRISM_DATA_DIR`，同时保留自定义目录和默认目录。完整副本含密钥文件，禁止分享。
3. 校验并替换应用，保留原有数据目录。首次打开会自动迁移数据库，旧库可能需要时间重建全文索引和事件归组。先确认订阅、收藏、标签和历史条目，再启动 MCP 客户端。
4. 如需回退，退出全部进程，先把升级后的目录改名留存，再还原升级前的完整副本及对应的旧程序。不要用旧程序直接打开已升级数据库。

## 跨设备迁移

在源设备的「本地备份」创建 JSON，在目标设备选择文件、校验并核对数量后再确认。恢复会替换目标知识库，应用先保存一份当前数据。核对原文、收藏、标签、手动拆分或合并的事件、历史简报、保存的问题和知识单元的引文、确认状态、修订与关联。必要时重新设置模型密钥、Webhook 和客户端路径，并补建向量索引。

JSON 是明文，含订阅链接、原文、手写知识和保存的问题。它排除密钥库、Webhook 凭据和向量。只导入可信备份。请勿用真实用户备份做 CI 测试。

## 接入 Agent

在最终安装位置打开「设置 → 集成」，将当前应用生成的 `mcpServers.prism` 合并到可信客户端配置中。移动应用后更新路径。MCP 通过 stdio 独立启动，Prism 窗口关闭时仍可使用。它可读取匹配的个人知识和引文，也能修改订阅和 Webhook。此通用配置权限较广，不能写入经验。只需项目权限时，请改用[使用手册](MANUAL.md)中的「项目连接」。源码开发时可将项目配置里的 prism-mcp 命令改为本机 python/.venv/bin/prism-mcp 的绝对路径，保留参数与环境变量。

也可让已安装的程序直接打印 JSON，输出不包含 HTTP 令牌或供应商密钥。

```sh
/Applications/Prism.app/Contents/MacOS/prism-sidecar mcp-config
/Applications/Prism.app/Contents/MacOS/prism-sidecar mcp --version
```

```powershell
& "$env:LOCALAPPDATA\Prism\prism-sidecar.exe" mcp-config
```

Windows 若选择了其他安装位置，替换命令路径。若指定其他数据目录，可设置 `"args": ["mcp", "--data-dir", "/absolute/path"]`。不要把整个 JSON 字符串作为一条命令执行。

随包的配置模板和 Agent Skill 位于 macOS 的 `Prism.app/Contents/Resources/mcp/` 或 Windows 安装目录的 `mcp/`。客户端接入后，先调用 `prism_list_sources` 核对订阅，再调用 `prism_daily_brief`、`prism_evidence` 和 `prism_get_item` 检查来源 ID 与原文。原有 12 个工具及参数保持兼容。

## 开发者复验

在仓库根目录运行 `npm run reference`，可从当前代码生成 OpenAPI 和 MCP 参数文件。运行 `npm run test:upgrade -- --previous "/path/to/v0.9.0/prism-sidecar"` 可用旧版和当前平台的候选程序演练升级、故障注入及冷备份回退。演练仅在隔离目录中进行。若使用上一份 RC7 试用包，额外传入 `--previous-version 1.0.0-rc.7`。


从仓库根目录安装已有依赖，按本机平台运行 `npm run package:mac` 或 `npm run package:windows`。构建脚本按 Rust 主机架构冻结程序。Windows 需要 x64 Python 和 MSVC Rust 工具链，构建阶段需要获取 NSIS 和 WebView2 安装资源。输出安装包旁的 SHA-256 文件由构建脚本生成。

macOS ARM64 本地试用构建使用 LZMA 压缩的 DMG，只对外层应用临时签名。打包脚本会挂载镜像，在临时目录检查应用签名、运行时和冻结服务启动，成功后才生成下载页。应用包中的 `Contents/MacOS/prism-sidecar` 依赖同一应用内的运行时。复验旧版或配置 MCP 时请保留整个应用目录。独立运行 `npm run freeze-sidecar` 仍生成单文件程序，Windows 构建不变。

- `npm run test:package` 验证冻结程序。默认使用 v0.5.0 的 Schema v6 测试结构。传入 `-- --legacy "/path/to/old/prism-sidecar"` 可让真实旧版程序生成隔离样本。
- `npm run test:package -- --providers` 额外使用本机 RSS 和模拟模型接口，分别验证冻结程序中的 DeepSeek、MiniMax 提炼路径。测试只使用临时凭据和合成文章。
- `npm run test:native` 构建独立调试壳并用原生 WebView 执行探针，使用临时配置、合成密钥和本机 RSS，不调用付费模型。测试会产生一条本机通知。通知插件接受请求仍需人工观察系统横幅。
- Desktop trial 工作流在两个平台分别制作、校验、安装并启动正式程序，运行原生探针和 MCP 检查，再交换合成备份进行双向恢复比对。它只保留短期构建产物，不创建 GitHub Release。Windows 自动安装和正式程序启动脚本仅用于一次性托管运行器。
- 真正的干净机器验收还需在两台未安装开发工具的目标设备上完成启动、同步、浏览简报、打开引用、退出及 MCP 接入。限制子进程 PATH 的测试不能替代该步骤。
