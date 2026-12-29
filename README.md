# Prism

[English](docs/README.en.md) · [Docker 一键安装](docs/DEPLOY-VERIFY.md#一键安装) · [标准 Compose](docs/DEPLOY-VERIFY.md#标准-docker-compose) · [云端 Agent 接入](#连接云端-agent) · [本机试用](#在本机试用) · [官方 Skill](packages/core/skills/prism/SKILL.md) · [Agent 使用手册](docs/AGENT-GUIDE.md) · [文档目录](docs/README.md)

**Prism 是一个自托管的个人知识库，供你和授权的 AI Agent 共同使用。** 你在浏览器里写 Markdown、整理资料、核对原文。Agent 通过 MCP 查找已有结论、引用具体版本，也能按你的授权提出修改或直接写入。

几个月前，你解决了一次安装故障。今天换了一个 AI 助手，问它“当时怎么修好的？升级安装也测过吗？”让它查阅你授权的复盘，就能从同一篇记录继续工作。你可以点开回答中的版本链接，核对当时到底测了什么。

[![Atlas 项目的启动故障复盘。第 3 版修正了验证范围，文末的引文仍指向测试记录 17 的第 1 份快照。](assets/atlas-zh.png)](docs/USER-GUIDE.md)

[Docker 体验包](https://github.com/zhengwn/prism/releases/tag/v0.9.1)本次更新加入 Linux 主机环境自检和两份独立 Compose 模板，保留云端 Agent 自动注册、浏览器授权和内置官方 Skill。工程版本仍为 [`0.9.1`](package.json)。已装过同版本的用户请先[核对构建](docs/DEPLOY-VERIFY.md#已装过-v091)。[0.9.1 更新说明](docs/PLAN-0.9.1.md) · [0.9.0 本机协作验证](docs/PLAN-0.9.0.md)已通过 · [1.0.0 评估](docs/PLAN-1.0.0.md)仍待真实跨厂商交接验证。

## 连接云端 Agent

**复制接入指令发给 Agent，再在自己的浏览器里选文档、确认授权。** 如果你已有域名，可以从 [Docker 一键安装到首次写入](docs/DEPLOY-VERIFY.md#一键安装)走完全程。已有实例请确认开启了 HTTPS 远程 MCP，Agent 平台支持远程 MCP、OAuth 动态客户端注册和浏览器授权。无需预登记客户端、手填回调地址或传递密钥。

1. **选择用途。** 空库先新建文档，填入标题 `Atlas` 并保存。点文档上的“授权 Agent”或“我的知识库”中的“连接 Agent”。只查资料保留“只读”，要写新子页选“新增文档”，要改已有正文选“修订文档”。点“复制接入指令”，发给可信的云端 Agent。指令只带服务地址、申请范围和接入步骤。
2. **确认授权。** 打开客户端提供的授权页，核对 Prism 地址并登录。检查“接收授权的域名”和完整回调地址确实属于该平台。选一篇入口文档。**授权页默认只读**，新增子页时选“读取和新增”，直接修订时选“读取、新增和修订”。核对现有及未来子文档的访问范围，再点“允许访问”。
3. **交给 Agent 具体任务。** 接入时只验证连接。可以让它查阅已授权的资料，或按[首次写入示例](docs/DEPLOY-VERIFY.md#让-agent-写第一篇文档)第 4 步发出任务并核对版本链接。Prism 在连接初始化时提供[官方 Skill](packages/core/skills/prism/SKILL.md)。在“Agent 接入”里可以查看范围和撤销连接。

查看[带截图的授权流程](docs/MCP-SETUP.md#云端-agent-的浏览器授权)。若客户端不能从聊天添加服务，可在其 MCP 设置中填入页面上的 HTTPS 地址，选择 OAuth。若不支持该授权方式，或需要“仅建议”，在目标文档点“授权 Agent” → “使用 API Key（兼容方式）”，按[密钥接入步骤](docs/MCP-SETUP.md#2-给-atlas-创建只读连接)操作。**凭据只填在客户端设置里，不发进聊天。**

## 在本机试用

建议先用虚构项目 Atlas 试一次。下面的临时实例同时开启网页和本机 MCP，**停止服务后会清空文档、附件和授权**。要长期保留内容，请从[持久库安装](#保留数据或在服务器上使用)开始。已有实例可直接[接入 AI](docs/MCP-SETUP.md)。

准备 Node.js 26 LTS 和 pnpm 12.31.0。使用包含[官方 Skill 文件](packages/core/skills/prism/SKILL.md)的这份源码，在项目根目录用 Bash 或 Zsh 运行以下命令。

```sh
pnpm install --frozen-lockfile
PRISM_LOCAL_MCP=1 PRISM_DEV_PORT=8789 pnpm dev:admin
```

1. 打开 [http://127.0.0.1:8789](http://127.0.0.1:8789)。临时实例的用户名和密码都是 `admin`。只在本机使用，请勿转发端口。
2. 点“新建文档”，标题填 `Atlas`，把下面的内容粘贴到正文，点“保存”。

   > 只重建前端无效。把运行时打入安装包后可以启动。仅验证测试机 A 首次离线启动。其他设备和升级安装未验证。

3. 在“全局搜索”输入 `重建 离线`，点“搜索”，再点 Atlas 旁的“打开最新版”。用浏览器写笔记、查资料，无需配置模型或提供模型密钥。

想试试截图中的完整流程？跟着[上手教程](docs/USER-GUIDE.md)添加子文档、收录测试记录、固定引文，再比较更正前后的两版结论。

## 让 AI 查一次 Prism

已在浏览器授权过的云端 Agent 可以直接提问。使用上面的本机试用实例时，在侧栏点“Agent 接入”，复制指令发给同机客户端。打开 Atlas 最新版，点“授权 Agent”，填连接名称，保留“只读”，点“生成 API Key”。把只显示一次的密钥填入客户端的 **Bearer Token** 设置。若 MCP 已关闭，先按[部署方式](docs/MCP-SETUP.md#1-确认-mcp-已开启)开启。

> Atlas 安装后打不开的问题最后怎么解决的？升级安装也验证过了吗？请附上依据。

检查客户端的工具记录，确认调用过 `prism_search`。回答应区分“测试机 A 首次离线启动成功”和“升级安装未验证”。点开引用链接，应能在登录后的 Prism 里看到对应版本。

**如果 AI 没有查库**，试着说“请先查 Prism 再回答”。客户端决定是否把初始化指引交给模型，模型也可能没有主动调用工具。参阅[手动配置和 Codex CLI 示例](docs/MCP-SETUP.md#3-在客户端添加-mcp-服务器)以及[验证步骤](docs/MCP-SETUP.md#4-用新会话验证)。需要本地文件时，可到“Prism 规则”点“下载官方 SKILL.md”。

**有自己的项目约定时**，在“Prism 规则”里点“新建规则”，写下要求，例如“每篇复盘分别列出已验证和未验证的平台”。点“预览发布”，勾选接收连接，再点“批准发布”。Agent 可[按任务读取这些规则](docs/MCP-SETUP.md#按连接发布自定义规则)。规则不会扩大权限。需要逐条审核修改时，另建“仅建议”连接，在“建议审核”中决定是否采纳。

客户端可能把读到的内容转给模型服务商。[撤销授权](docs/MCP-SETUP.md#排错与撤销)无法收回已经传出的内容。结束本机试用时，在终端按 Ctrl+C。

## Prism 如何工作

```mermaid
flowchart LR
    Web["浏览器"] -->|Web API| Core["Prism 服务<br/>检查权限与版本"]
    Agent["AI 客户端"] -->|MCP| Core
    Core --> DB[("SQLite<br/>正文、历史与搜索索引")]
    Core --> Files["附件文件"]
```

- **文档记录结论，资料保留依据。** 每篇文档都能有子页。测试报告、网页摘录和附件可以单独收录，供多篇文档引用。普通关联跟随最新快照，固定引文保留当时的原文和位置。Prism 不会主动抓取来源网址。
- **搜索只返回当前有权读取的内容。** 文档权限随树继承，可逐页设例外。资料只在从文档首次收录时复制当时的权限，此后单独管理。给 Agent 开放一篇复盘后，若还想让它核对已有测试记录，请检查“资料权限”。
- **人和 Agent 读写同一份记录。** 保存会留下作者和版号，旧版仍可回看。两方同时修改时，服务会拒绝基于旧版的覆盖。恢复历史内容也会生成新版。全文检索可离线使用，[本机语义检索](docs/OPERATIONS.md#检索和本机向量化)默认关闭。

了解[一次检索和修订如何完成](docs/ARCHITECTURE.md#从一次提问看架构) · [文档、资料与权限](docs/design/domain-model.md) · [产品定位](docs/PRODUCT.md)

## 保留数据或在服务器上使用

**在自己电脑上使用**　按[源码启动说明](docs/OPERATIONS.md#从源码启动)建立持久库，再[创建所有者](docs/OPERATIONS.md#首次登录与恢复访问)。已有源码服务库请先看[升级说明](docs/OPERATIONS.md#首次启动与旧版本)。服务版不会自动导入[桌面版](docs/DESKTOP-ARCHIVE.md)数据。

### 在 Linux 上用 Docker 部署

**直接使用已有的 Linux Docker 主机。** 一键安装支持 AMD64 和 ARM64，需要本机 Docker Engine、Compose 插件和[命令行工具](docs/DEPLOY-VERIFY.md#一键安装)。只在本机使用网页无需域名。

- 已装过 v0.9.1 的用户请[核对安装目录中的 `REVISION`](docs/DEPLOY-VERIFY.md#已装过-v091)。同版本更新不会自动升级旧包，请保留原目录和卷。上一构建 `c257afa` 已支持浏览器授权和官方 Skill，缺少安装器自检和面板的容器终端提示。更早的版本仍可[使用 API Key 接入](docs/DEPLOY-VERIFY.md#使用-api-key-接入)。
- 从 v0.9.0 或旧验证包迁移时，务必先[备份并停止旧实例](docs/DEPLOY-VERIFY.md#从旧版本迁移)。v0.9.1 沿用 Schema 16，与这些版本使用不同的数据卷，须在首次安装时选择恢复。

全新安装时在服务器的私有终端执行以下命令。若想先[只检查环境](docs/DEPLOY-VERIFY.md#只检查环境)，可下载本次发布的 [install.sh](https://github.com/zhengwn/prism/releases/download/v0.9.1/install.sh)，运行 `sh install.sh --check`。

```sh
curl -fsSL https://github.com/zhengwn/prism/releases/latest/download/install.sh | sh
```

有独立域名且已解析到服务器、TCP 80 和 443 空闲并可从外网访问时，依次选 **2 自动 HTTPS → 输入域名 → 2 开启 MCP → 回车新建空库 → 核对后输入 `y`**。已有宿主机代理时第一项选 [4](docs/DEPLOY-VERIFY.md#使用宿主机反向代理)。默认仅提供服务器本机 Web，MCP 关闭。

用向导的 Web 地址和一次性码在 10 分钟内创建所有者。恢复旧库后用原账号登录，重新授权 Agent。新建并保存 `Atlas`，点“授权 Agent” → “新增文档” → “复制接入指令”，发给可信的云端 Agent。在浏览器核对回调，选中 Atlas 和“读取和新增”，点“允许访问”。再按[首次写入示例](docs/DEPLOY-VERIFY.md#让-agent-写第一篇文档)交给它一项写作任务，核对新子文档、署名和版号。

**用 NAS、宝塔或 1Panel 管理容器时**，可直接[导入镜像并使用标准 Compose](docs/DEPLOY-VERIFY.md#标准-docker-compose)，无需运行向导。从同一发布页下载对应架构的 `prism-ubuntu-*.tar.gz` 和一份模板，选本机 Web 的 `compose.yaml` 或独立域名的 `compose.https.yaml`。HTTPS 还需将架构包内的 `configure.mjs` 放在模板旁。**请新建独立的 Compose 项目目录，切勿覆盖向导安装目录中的 `compose.yaml`。**

想带走资料时，用[完整备份](docs/OPERATIONS.md#终端命令)保留历史和附件，用 [Markdown 导出](docs/OPERATIONS.md#离线-markdown-副本)离线阅读。

[更多使用说明](docs/README.md) · [安全与隐私](docs/SECURITY.md) · [更新日志](docs/CHANGELOG.md) · [路线图](docs/ROADMAP.md) · [参与开发](docs/CONTRIBUTING.md)

## 许可证

Prism 服务版的自有代码和文档采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。这是一份源码可用许可证，不符合 OSI 的开源定义。第 2 条排除 Anthropic、其关联方及条款列明的相关人员和系统。其他使用者可以按条款修改、分发和商用，分发时须保留版权声明、许可声明和排除条款。

独立使用者为自身目的仍可选择开发工具。此类使用不授予 Anthropic 留存项目内容、训练或评估模型等权利。具体范围以[许可原文](LICENSE)为准。

此前按 GPL-3.0-or-later 授出的副本继续适用原许可。[桌面版归档](docs/DESKTOP-ARCHIVE.md)和第三方组件保留各自的许可。参见[第三方声明](docs/licenses/THIRD_PARTY_NOTICES.md)与[依赖许可原文](docs/licenses/THIRD_PARTY_LICENSES.txt)。
