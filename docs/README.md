# Prism 文档

[中文首页](../README.md) · [English](README.en.md) · [下载 v0.9.1 体验版](https://github.com/zhengwn/prism/releases/tag/v0.9.1) · [更新日志](CHANGELOG.md)

## 从你的任务开始

| 你想做什么 | 推荐入口 |
| --- | --- |
| 先看看 Prism 能做什么 | [用一篇笔记试用](../README.md#在本机试用) · [产品定位](PRODUCT.md) · [实际使用场景](SCENARIOS.md) |
| 有域名，想装好后让 Agent 写文档 | [Linux Docker 一键安装与首次登录](DEPLOY-VERIFY.md#一键安装) · [选用途、在浏览器授权并核对第一次写入](DEPLOY-VERIFY.md#让-agent-写第一篇文档) · [接入排错](DEPLOY-VERIFY.md#卡在哪一步) |
| 写一篇以后能查证的复盘 | [在浏览器中写作、引用原文、纠正和回看](USER-GUIDE.md) |
| 让现有 AI 客户端读取 Prism | [云端 Agent 浏览器授权](MCP-SETUP.md#云端-agent-的浏览器授权) · [API Key 接入](MCP-SETUP.md#2-给-atlas-创建只读连接) · [Codex CLI 手动配置](MCP-SETUP.md#codex-cli-示例) · [验证连接](MCP-SETUP.md#4-用新会话验证) |
| 让 Agent 知道何时查库、怎样写回 | [随 MCP 连接提供的官方 Skill](../packages/core/skills/prism/SKILL.md) · [核对客户端是否使用指引](MCP-SETUP.md#让-agent-主动查库) · [按连接发布自定义规则](MCP-SETUP.md#按连接发布自定义规则) |
| 作为 Agent 接手一个项目 | [Agent 使用手册](AGENT-GUIDE.md) · [查证与引用](AGENT-GUIDE.md#只读查证) · [建议与写回](AGENT-GUIDE.md#按任务和权限写回) · [失败处理](AGENT-GUIDE.md#失败时如何处理) |
| 理解数据存在哪里、谁能读到 | [一次提问如何经过 Web、MCP 和存储](ARCHITECTURE.md#从一次提问看架构) · [文档与资料的权限](design/domain-model.md) · [安全与隐私](SECURITY.md) |

## 日常使用

- **写作与整理**　[模板和文档链接](USER-GUIDE.md#整理文档和复用写法) · [搜索与版本比较](USER-GUIDE.md#搜索纠错和回看) · [恢复单篇文档](OPERATIONS.md#恢复单篇文档) · [回收站](OPERATIONS.md#回收站)
- **保留依据**　[收录资料与固定引文](USER-GUIDE.md#收录测试记录固定一句原文) · [修订引文与替换附件](USER-GUIDE.md#修订引文和替换附件可选) · [查找文件占用](OPERATIONS.md#附件存储盘点)
- **与 Agent 协作**　[选择连接权限](MCP-SETUP.md#要让-agent-帮忙维护文档) · [核对资料授权](USER-GUIDE.md#让-agent-核对原文) · [审核建议](USER-GUIDE.md#请本机-agent-提建议可选) · [移动与授权](OPERATIONS.md#移动与授权) · [排错与撤销](MCP-SETUP.md#排错与撤销)

## 安装与维护

| 场景 | 操作说明 |
| --- | --- |
| 只在本机使用网页并保存数据 | [标准 Docker Compose，源码构建或载入本地镜像](DEPLOY-VERIFY.md#标准-docker-compose) · [直接用 Node.js 启动](OPERATIONS.md#从源码启动) · [首次登录与恢复访问](OPERATIONS.md#首次登录与恢复访问) |
| 用 NAS、宝塔或 1Panel 管理项目 | [导入发布镜像](DEPLOY-VERIFY.md#导入已有镜像) · [本机 Web 模板](../deploy/docker/compose.yaml) · [HTTPS 模板](../deploy/docker/compose.https.yaml) · [在容器终端获取设置码](DEPLOY-VERIFY.md#创建所有者和日常管理) |
| 在 Linux Docker 主机上配置远程访问 | [安装向导](DEPLOY-VERIFY.md#交互安装) · [HTTPS 与反向代理](DEPLOY-VERIFY.md#使用宿主机反向代理) · [API Key](DEPLOY-VERIFY.md#使用-api-key-接入) · [预登记 OAuth](DEPLOY-VERIFY.md#可选-oauth) · [让两个 Agent 交接](DEPLOY-VERIFY.md#让两个-agent-交接) |
| 升级或迁移 | [已装过 v0.9.1，核对构建](DEPLOY-VERIFY.md#已装过-v091) · [从 v0.9.0 或验证包迁移](DEPLOY-VERIFY.md#从旧版本迁移) · [早期服务库](OPERATIONS.md#首次启动与旧版本) · [桌面版归档](DESKTOP-ARCHIVE.md) |
| 防止数据丢失 | [手动备份与恢复](OPERATIONS.md#终端命令) · [自动备份与巡检](OPERATIONS.md#自动备份与巡检) · [检查恢复点](USER-GUIDE.md#确认最近的恢复点) |
| 导出与可选服务 | [离线 Markdown 副本](OPERATIONS.md#离线-markdown-副本) · [附件存储迁移](OPERATIONS.md#切换附件存储) · [本机向量化](OPERATIONS.md#检索和本机向量化) |

## 原理与开发

[当前架构](ARCHITECTURE.md)记录已经实现的行为。设计文档也包含目标和待验证方案。修改仓库代码请看[贡献指南](CONTRIBUTING.md)和[仓库协作说明](../AGENTS.md)。

- **架构**　[Core 服务装配与依赖边界](ARCHITECTURE.md#core-服务装配与依赖边界) · [服务设计](design/server-architecture.md) · [Web 交互](design/web.md) · [存储](design/storage.md) · [部署](design/deployment.md)
- **MCP 开发**　[工具清单](ARCHITECTURE.md#本机-agent-接入) · [接口设计与调用示例](design/mcp.md) · [资料收录与引文](design/mcp.md#资料收录与引文示例) · [Skill 设计](design/skills.md)
- **测量与验收**　[检索质量](SEARCH-QUALITY.md) · [性能与容量](PERFORMANCE.md) · [本机专项验收](RELEASE-ACCEPTANCE.md) · [真实跨厂商交接要求](PLAN-1.0.0.md#外部验收记录要求)
- **版本**　[路线图](ROADMAP.md) · [0.9.0 本机协作验证](PLAN-0.9.0.md) · [0.9.1 修正与验收](PLAN-0.9.1.md) · [1.0.0 稳定交付评估](PLAN-1.0.0.md)
- **项目资料**　[安全报告](SECURITY.md#私下报告--report-privately) · [许可证](../LICENSE) · [第三方声明](licenses/THIRD_PARTY_NOTICES.md) · [品牌资料](../assets/BRAND.md)
