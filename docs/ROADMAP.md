# Prism 产品路线图

> **产品愿景**　Prism 是本地优先的个人知识底座。目标是让你通过日常应用获取资讯、辨析内容、沉淀经验，让不同 Agent 经授权通过 MCP 写入和复用知识。用户掌握主动权，个人画像、规划和任务执行留给 Personal Agent。

**当前目标版本是 1.0.0，开发中，尚未正式发布。** 已完成的 RC7 提供文章、知识单元、来源对照、修订与 MCP 证据读取。第一阶段源码已支持私人随手记，文章知识单元仍需绑定文章和逐字引文，第二阶段已在独立的项目 MCP 连接中支持提交任务经验，第三阶段已在本地实现跨客户端复用和修订建议。详见[产品定位](PRODUCT.md)、[目标架构](design/knowledge-base.md)和[现行实现](ARCHITECTURE.md)。

## 版本规则

统一使用 `主版本.次版本.修订号`。按可交付成果定版本，平时用任务、提交和验收记录区分进度。开发、试用、正式发布是不同状态，编号本身不代表已经发布。

| 例子 | 何时调整 |
| --- | --- |
| 1.0.0 | 首次稳定交付前，各阶段共用一个目标版本。试用包以构建日期和 SHA-256 区分 |
| 1.0.1、1.0.2 | 已发布版本的兼容性修复、性能与体验改进。可合并多个改动后再发布 |
| 1.1.0 | 一组面向用户的新能力完整交付，保持既有接口兼容 |
| 2.0.0 | 确有无法兼容的公开接口或工作流变化，先给出迁移与回退方案 |

数据库 Schema、备份格式、单条知识的修订号独立演进。历史 RC 编号、已生成的文件名和校验值保持原样。没有新的发行决策时，不为单次开发自动升版。

## 下一阶段

1.0.0 的核心验收是一次经历能被人和不同 Agent 可靠复用。先做完以下三个阶段，暂缓稳定发布。后续优先级不预占版本号。

| 1.0.0 开发阶段 | 优先级 | 交付内容 | 用户验收场景 |
| --- | --- | --- | --- |
| 一 · 自由记录 | P0 | 多来源材料与独立记录，Markdown 阅读编辑、可选结构化字段、版本与本地检索 | 空库离线写一句经验，不选文章或问题。补充做法后能搜到并恢复旧版。旧引文与备份仍可核验 |
| 二 · Agent 写入 | P0 | 区分连接身份和项目范围，支持只读、待确认和直接新增。优先验证 `prism_capture` 与 `prism_save_experience` | 同一任务重试只写一次。用户能查作者和验证范围。拒绝未授权写入、越权读取和伪造确认 |
| 三 · 跨 Agent 复用 | P0 | 统一检索、按 ID 读取、`prism_get_context`、带修订检查的更新与建议 | Agent A 记录失败尝试和最终方案。Agent B 在新会话中找到依据、限制及遗漏项。用户纠正后再查得到新版 |
| 稳定交付 | P0 | 完成以上流程、知识质量复验、升级恢复、发行与隐私验收 | 独立完成记录、授权、跨客户端复用、撤权和迁移，满足下方稳定版清单 |

## Agent 写入进度

第二阶段已在本地实现项目连接、三种权限、独立审核和人工确认。真实 stdio 已验证写入、项目隔离、重试冲突和运行中撤权。项目列表仅检索已入库的 Agent 记录。私人记录和文章引文权限保持独立。macOS 安装包内的项目工具已通过真实 stdio 进程验收，Codex CLI 已通过离线接入试验，其他客户端仍待试用。

## 跨 Agent 复用进度

第三阶段已用隔离样本和真实 stdio 进程复验同项目跨连接检索、按 ID 查指定修订、人工纠正、建议采纳、并发冲突、越权拒绝与撤权。检索在本地按任务词匹配，返回验证范围、限制、缺失字段和不同结果提示。默认关闭建议权限，旧授权不会自动升级。当前记录来源仍分开，私人笔记不加入项目检索。本批次已完成 macOS 原生验证和本机升级恢复。Codex CLI 独立会话已通过本地工具调用验收。接下来复验 Windows、跨系统迁移和独立试用。

## 自由记录开发清单

第一阶段已在本地实现首个验收流程。独立自述可附加多份手动材料，保留来源说明，未核验为外部事实。文章继续使用原知识单元的引文校验。目标架构中的稳定组织 ID 与跨材料证据关联尚未实现。macOS 原生 WebView 已验证空内容库随手记、重启、编辑和恢复。

1. 区分原始材料、知识记录与组织关系。手写记录允许无文章，自述保留作者与时间。旧单元继续校验引文。验证新库、旧库和备份往返。
2. 提供全局快速记录入口，输入一句话即可保存。标题、问题、项目、标签与结构化补充均可选。离线使用不需要配置密钥。
3. 统一搜索找到笔记与文章。编辑 Markdown 后结构化字段不丢失，并发修订冲突可安全处理。
4. 不自动读取对话历史，不批量重提炼，不默认向已有 MCP 客户端暴露新增私人记录。先完成权限验证，再开放新增写入。

## 后续能力

| 优先级 | 方向 | 验收场景 |
| --- | --- | --- |
| P1 | 每日 AI 资讯与首页 | 快速阅读重要变化，保留全部原文入口。首页可直接记录、检索或回看最近经验 |
| P1 | 文本与链接辨析 | 先检查论证，再按授权联网核实。支持与反驳分别有出处，证据不足时明确指出 |
| P1 | 项目、主题和问题 | 同一经验能从多个问题找到。改名不丢引用，重新归组不扩大访问范围 |
| P2 | 图片与截图 | 标记图中主张的位置和识别疑点，用户可纠正识别错误 |
| P2 | 视频与音频 | 从结论回到字幕或转写片段和时间位置，缺少材料时不推断完整内容 |
| P2 | 综合研究 | 用户发起跨材料比较，每条更新建议可回溯、拒绝和撤销 |
| P3 | 生活领域 | 从 AI、工作和技术扩展到消费、学习和家庭，先验证各领域的证据质量与误判成本 |

## 贯穿版本的验收任务

用一次桌面应用打包任务验证。人记录“安装后要在干净环境试运行”，一个获授权的 Agent 记录打包失败的原因、解决方法与实测平台。另一个 Agent 只凭任务描述取回这些内容，指出尚未验证的平台。人修改结论并撤销权限，复验最新修订、拒绝越权和备份恢复。

沿用 RC7 的发行阻断项。本批次 macOS 试用包已通过本机升级回退和 18 张表备份恢复，详见[验收记录](ACCEPTANCE.md)。RC1 已通过[双平台自动验收](ACCEPTANCE.md)，后续本地候选版不能沿用其 Windows 结论。RC4 的人工对照、在线模型质量与费用评测仍待完成。新旧能力均使用隔离样本验证，未经授权不外发历史材料。历史版本的功能与验收记录见下文。

## 已有能力与历史验收

| 阶段 | P0 交付及验收 | P1 |
| --- | --- | --- |
| RC3 阅读体验 | 顶栏统一查看采集、提炼、向量队列和异常。单源失败不挤占阅读区。能查看详情、重试并回到文章 | 单项重试、尝试次数、今日调用量、耗时记录 |
| RC4 价值判断 | 30–50 篇混合样本对照旧摘要。支持多标签、证据检查与放弃提炼。记录误提、漏提与无依据结论 | 分类型分析费用和失败样本 |
| RC5 知识库 | 一篇材料产生零至多个独立知识单元。可按问题查找、确认、修订并返回准确引文 | 按类型和状态筛选 |
| RC6 合并与更新 | 去重、多源支持及冲突提示，保留历史版本，模型不能覆盖人工修订 | 显示前后变化和过期提醒 |
| RC7 问答与 MCP | 人和 Agent 获得相同依据，区分事实、观点、推断和冲突，证据不足能拒答 | 引用版本与纠错入口 |

## 早期版本与发布前置条件

RC7 已覆盖采集、提炼、事件关联以及带引用的知识库问答。各阶段围绕三个用户问题验收。

1. **采集和提炼**时，哪些内容没有收进来，哪些还在等待处理？
2. **关联**多篇报道后，今天发生了哪些值得关注的新变化？
3. **应用**已有知识时，我和 Agent 能否查到同一份依据，并回到原文核实？

| 版本 | 用户能完成的事 | P0 必交付 | 前置条件 |
| --- | --- | --- | --- |
| v0.5.1 | 发现漏收并补回 | 部分失败可见、可重试，保留回溯窗口 | v0.5.0 |
| v0.6 | 先读原文，再等提炼 | 后台队列、断点恢复、备份与恢复 | v0.5.1 的失败语义 |
| v0.7 | 用一份简报读懂今天的变化 | 跨源事件、纠错、带出处的每日简报、MCP 读取 | v0.6 的稳定条目与任务状态 |
| v0.8 | 针对历史资料提问并核实答案 | 证据检索、引用问答、Agent 获取证据 | v0.7 的事件与来源关联 |
| v0.9 | 在新电脑安装、迁移并接入 Agent | 桌面安装包、MCP 分发、原生验收 | v0.6 的备份格式、v0.8 的接口 |
| 1.0.0 | 安全升级并长期使用 | 升级与恢复验证、隐私说明、新手引导、稳定发布 | 三个开发阶段验收通过，完成发行清单 |

**优先级按版本判断。** P0 未通过验收就不发布该版本。P1 在 P0 稳定后按列出顺序推进，可顺延。P2 和 P3 结合试用反馈决定排期。遇到数据丢失、密钥泄露或升级破坏旧库的风险，优先暂停功能交付并修复。

## v0.5.1 · 让同步结果可信

- [x] **P0** 区分抓取失败、条目入库失败和提炼失败。把各阶段计数及原因从 Python 同步管线传到任务记录和桌面结果提示，部分失败时提供重试入口。
- [x] **P0** 入库失败时保留首次回溯窗口，重试跳过已入库条目。仅提炼失败时保留原文，允许单独重提炼。
- [x] **P1** 在信息源详情展示最近一次成功时间和失败历史，便于判断数据是否过期。

**验收**　用真实 RSS 解析器读取固定样本，首次同步让一篇 15 天前的文章写入失败，另一篇成功。界面须报告部分失败。恢复写入后重试仍回溯 30 天，两篇各入库一次；全部成功后才切换到默认 7 天窗口。

**验证记录（2026-12-16）**　[各测试套件的实测结果](../README.md#本地验证结果)与[同步 API 契约](./ARCHITECTURE.md#sync)可供复验。真实 RSS 解析器配合固定样本和模拟写入异常，验证首次同步部分失败、重试补回旧条目、去重及窗口收窄。数据库 v6 → v7 升级测试保留旧记录，旧记录不追溯分阶段计数。中文浏览器测试使用模拟后端，覆盖从收件箱跳转到单源重试、查看失败历史。隔离数据目录的 Sidecar 冒烟测试从 Hacker News 入库 114 条，未启用模型。

**范围**　同一源重试会重新抓取，能补回的内容受上游仍提供的条目和回溯窗口限制。提炼失败沿用设置页的待处理批次。信息源显示上次成功采集时间和最近五次失败，采集成功与模型提炼分开计数。

## v0.6 · 先入库，后台提炼

- [x] **P0** 原文保存后立即可读、可全文检索。Python 侧持久化提炼和向量化任务，限制并发，支持取消、失败重试和重启恢复。界面分别显示采集与处理进度。
- [x] **P0** 在增加事件和简报数据前，提供带版本的本地备份、校验与恢复。覆盖订阅、条目、收藏、标签和提炼结果，排除密钥，向量索引允许重建。
- [x] **P1** 支持按源暂停处理、批量重试和配置每日模型调用上限。

**验收**　模拟模型持续超时，确认后续来源仍能入库。处理中强制退出并重启，已完成条目不重复入库或重新提炼，待处理任务可继续。将备份恢复至空目录，逐项比对用户数据；损坏备份不能覆盖原库。

**本地验收（2026-12-16）**　[处理与备份测试](../python/tests/test_processing.py)覆盖模型挂起时继续采集、实际强退子进程后的断点恢复、向量任务跨重启、暂停与批量重试、v7 全文索引升级、空库还原、损坏文件拒绝与写入中断回滚。真实 Sidecar 使用临时数据库，从 Hacker News 入库 114 条，未调用付费模型。[浏览器测试](../e2e/smoke.spec.ts)覆盖原文、额度、暂停和恢复二次确认。[测试汇总](../README.md#本地验证结果)

**Windows 预查**　冻结脚本和 Rust 启动逻辑已有 `.exe` 分支，锁文件包含 PyInstaller、sqlite-vec、httptools、pydantic-core 的 Windows x64 wheel，uvloop 依赖排除 win32。当前仅在 macOS ARM64 做静态核对，Windows 实机构建、启动和安装未验证。

## v0.7 · 跨源事件与每日简报

- [x] **P0** 先按时间、标题和实体生成候选事件，保留每篇原始条目及来源。允许手动合并、拆分，后续同步保留用户纠正结果。
- [x] **P0** 按用户本地日期生成可回看的简报，区分新事件和已有事件的更新。每条列出变化、来源、发布时间及原文链接。无模型时提供按事件分组的原文列表。
- [x] **P0** 桌面端与只读 MCP 工具共用事件和简报查询，返回稳定的事件 ID 和条目 ID。备份覆盖事件、纠错记录与历史简报。
- [x] **P1** 支持关注主题、屏蔽事件、按兴趣排序和简报就绪通知。

**验收**　用固定样本覆盖同一发布的三篇报道、同名产品的不同发布、次日跟进和无更新日。核对聚合与拆分、次日新增信息及引用。重复生成同一天的简报不产生副本，MCP 与界面返回相同来源。

**本地验收（2026-12-16）**　[事件回归样本](../python/tests/test_events.py)覆盖三源同一发布、同名不同版本、同厂商不同产品、次日进展、无更新日、重复生成、本地零点、兴趣排序和屏蔽。验证手动纠错经过后续入库、重启和 v2 备份还原仍生效，v1 备份能补建事件。HTTP 与 MCP 查询对比了完整结果。[浏览器测试](../e2e/smoke.spec.ts)检查历史选择、原文链接、完整时间线和拆分确认。真实 Sidecar 冒烟测试从 Hacker News 新增 114 条，未使用模型密钥。

**已知边界**　按标题和时间匹配可能漏掉意译或不同语言的报道，也可能误合并。摘要仅做文本去重，未做事实级差异判定。历史简报随条目提炼、迟到报道和人工纠错更新。实际桌面系统通知投递待原生验证。

## v0.8 · 可核实的知识库问答

- [x] **P0** 支持按时间、来源、标签和事件限定检索范围。以 FTS5 为基础，有向量索引时增加语义召回，未配置 MiniMax 也能使用关键词检索。
- [x] **P0** 回答中的关键结论关联条目、原文片段和链接。来源冲突时列出分歧，证据不足时明确告知。没有可用生成模型时直接展示证据。
- [x] **P0** MCP 提供只读证据查询，复用桌面端的筛选和引用规则。Agent 可使用自己的模型，不强制再次调用 Prism 配置的模型。
- [x] **P1** 增加主题时间线、保存问题及新证据提醒，支持导出带引用的 Markdown。

**验收**　维护一组有答案、无答案、来源冲突和日期越界的中英文问题。逐条核实引用能打开且支持对应结论，过滤范围外的内容不能成为依据。分别验证有向量、无向量及无模型三种配置。

**本地验收（2026-12-16）**　[问答测试](../python/tests/test_qa.py)以固定中英文样本验证有答案、无匹配、分歧、时间越界、错引与编造数字。使用真实 SQLite FTS5 和 sqlite-vec，模型与向量服务使用模拟返回。覆盖 MCP 只读查询、无模型降级、额度耗尽、保存问题、新证据计数、旧备份恢复和 Markdown 导出。[浏览器测试](../e2e/smoke.spec.ts)验证筛选、条目跳转、原文链接、时间线、保存及中文深色模式的分歧展示。隔离目录的真实联网冒烟测试采集 Hacker News 114 条。[测试汇总](../README.md#本地验证结果)

**已知边界**　引用检查能拒绝无效 ID、找不到的片段和部分明显矛盾，无法证明每个结论都由原文充分支持。来源分歧依赖模型识别。新证据提醒只按本地关键词匹配，不自动发送问题给模型。付费模型实际表现、外部链接实时可用性和系统通知投递仍需另行验证。

## v0.9 · 桌面与 Agent 试用范围

- [x] **P0** 构建 macOS ARM64 自包含 DMG，提供可直接启动的 `prism-sidecar mcp`、按安装路径生成的配置和 Agent Skill。
- [x] **P0** 建立两平台共用的安装包测试、原生 WebView 探针和备份交换工作流。保留独立 Playwright 浏览器测试。
- [x] **P0** 在 macOS 上验证真实 v0.5.0 数据目录升级、备份恢复、MCP 12 个工具的注册及代表性只读调用。记录[接口和部署边界](./ARCHITECTURE.md#进程边界)。
- [x] **P0** 在 Windows x64 托管环境实际构建并安装 NSIS，复验应用启动、同步、问答、简报引用、密钥、重启、通知、退出清理与独立 MCP。
- [x] **P0** RC1 在两个托管平台互换合成备份，恢复后重新导出的 10 张表逐行一致。当前 18 张表的跨平台恢复仍需重新验收。
- [ ] **P0** 在两台未安装 Python、uv 和 Node.js 的干净系统上完成试用验证，人工观察桌面通知。
- [x] **P1 备用方案** 提供 SHA-256 校验文件及[手动升级与回退说明](./TRIAL.md)，明确标记未签名分发状态。
- [ ] **P1** 配置发行证书、Apple 公证及签名更新服务。未配置时不提供自动更新。

**本机实测（2026-12-16）**　使用隔离目录和本机 RSS 样本，不使用个人数据库、真实模型密钥或外部 Webhook。旧版冻结程序生成订阅、文章、星标和中文标签，新版升级后比对数据、重建全文索引并加载 sqlite-vec。新增事件拆分、保存问题后，导出并向空目录恢复，逐表比较备份内容。退出 HTTP 服务后独立启动 MCP，完成协议握手、列举工具、读取条目、事件、简报和证据。冻结 MCP 在 EOF 后的异常已修复。

**原生边界**　正式程序从校验后的 DMG 复制到临时目录，实测启动和系统退出。另用独立调试壳加载生产前端和随包运行时，检查 WebView 交互、模拟密钥加密保存、配置令牌隔离、进程重启和通知调用。已修复 macOS 系统退出跳过 `ExitRequested` 时遗留 Sidecar 的问题。子进程 PATH 排除了 Python、uv、Node 和 npm，本机本身仍有开发工具。后续跨平台工作流已通过。

**发布前验收**　在两台目标系统上完成安装、首次同步、查看简报、接入 MCP 并打开引用。升级后比对订阅、条目、收藏、标签和事件纠正记录，退出后无残留 Sidecar。未完成的 P0 继续阻止正式发布。

## 1.0.0 · 首个稳定版验收

- [x] **P0** 在 macOS 隔离环境验证手动快速记录、跨 Agent 写入和复用、权限撤销、版本保护与本机迁移。Codex CLI 已通过跨会话复验，不同客户端互通和跨系统试用仍待完成。详见上方[下一阶段](#下一阶段)。
- [ ] **P0** 完成知识质量人工对照与费用评测，核对来源、适用条件和拒答行为。已完成[离线抽样与逐字核对](ACCEPTANCE.md)。人工判定尚未完成，在线费用评测不在本轮授权内。

**RC2 试用反馈**　启动时独立等待本地知识库就绪，超时后可手动重试并保持自动连接。收件箱将来源和筛选移至顶部，取消未选择文章时的空白预览栏，简化条目和提示。见[回归测试](../e2e/startup.spec.ts)。

- [x] **P0** 首次启动引导用户添加来源、完成同步、查看简报、查找证据和创建备份。未配置模型也能完成基础阅读流程。
- [x] **P0** 提供提炼、向量请求、问答生成和 Webhook 四项独立的设备外发控制，说明接收方、数据范围和关闭方式。
- [x] **P0** 随候选包交付[手册](MANUAL.md)、[MCP/API 参考](REFERENCE.md)、[版本说明](RELEASE.md)、[升级与恢复指南](TRIAL.md)、平台清单与校验信息。在 macOS 演练从 v0.9.0 升级和回退。
- [ ] **P0** 完成 Windows 真实上一版升级与失败恢复、干净系统双向迁移和独立试用，记录问题并关闭发布阻断项。
- [ ] **P0** Prism 自有软件已采用 [GPL-3.0-or-later](../LICENSE)，已整理[第三方声明](../THIRD_PARTY_NOTICES.md)。公开分发前核对对应源码与实际随包组件。已补齐中英文 README、贡献规范、问题与 PR 模板及[安全报告流程](../SECURITY.md)。建库后需启用私密报告或提供可用的私密渠道。确认维护者和联系渠道后审核[隐私政策](PRIVACY.md)及[服务条款](TERMS.md)。经授权发布正式文档、下载页和稳定包。现有下载页只在本地生成。
- [x] **P1** 提供按场景组织的订阅建议、简报样例和 Agent 工作流示例。

**验收**　两平台分别演练全新安装、从上一版升级和升级失败后的恢复。试用者能依照公开文档独立完成从订阅到查证、从备份到恢复的全过程。记录候选包版本、测试环境、结果和遗留限制后再发布。

**候选版记录**　详见[验收清单](ACCEPTANCE.md)和[自动化测试汇总](../README.md#本地验证结果)。v0.9 的未完成 P0 继续作为发布条件。

## 如何判断方向有效

| 从何时开始 | 观察指标 | 怎样使用结果 |
| --- | --- | --- |
| 自由记录 | 从输入到保存所需操作、重新检索成功率 | 排查强制整理步骤和遗漏的自述记录 |
| Agent 写入 | 重复写入、越权读写、误标为人工确认的记录 | 三类回归样本中的错误均须为零 |
| 跨 Agent 复用 | 换客户端后找到历史方法、风险与验证缺口的比例 | 对照任务记录逐项核实，检查是否引用失效版本 |
| 资讯与辨析 | 简报重复率、查证耗时、缺乏证据的断言数 | 通过自愿试用反馈调整排序与辨析规则 |
| v0.5.1 | 注入失败后未被报告的条目数、重试后重复入库数 | 两项在回归样本中都必须为零 |
| v0.6 | 首篇可读时间、全部提炼耗时、重启后遗留任务数 | 同一批样本对比版本，区分抓取与模型瓶颈 |
| v0.7 | 固定事件样本的误合并与漏合并数、试用者手动纠正次数 | 优先降低把不同事件合并的风险 |
| v0.8 | 有依据的结论占比、无答案问题正确拒答率、引用可打开率 | 分开评估检索质量和生成质量，保留失败样本 |

用固定样本、本地诊断和用户自愿提供的试用反馈建立基线，默认不上传阅读记录或问题。未建立基线的体验指标先记录，再决定发布阈值。

## 其他候选需求

- **更多信息源**：现有订阅无法覆盖高频需求时再扩展，优先维护已有抓取器。
- **本地向量模型与更多供应商**：根据离线需求、成本和检索评测决定，切换模型前需验证索引重建。
- **知识图谱可视化**：先验证事件和主题关联能帮助用户找到资料，再评估图形界面。
- **跨设备同步、团队协作、macOS Intel 支持**：分别评估冲突处理、权限模型和平台维护成本，不作为 1.0.0 发布条件。

---

## 历史交付记录

> 以下版本号、测试数量、待办与技术选型按当时记录保留。当前能力以[使用手册](MANUAL.md)为准。

以下按原版本保留当时的范围和测试记录。历史待办的优先级以上方规划为准，当前检查项目见 [CI 配置](../.github/workflows/ci.yml)。

- **v0.1** ✅ 完成（2026-05）：Tauri + React + Python 假数据 + 主题 + i18n + smoke
- **v0.2a** ✅ 完成（2026-06）：SQLite + RSS/HN 真抓取 + DeepSeek 中文提炼 + 调度 + Tauri keychain
  - Producer commits: `6d06cd2`（Tauri）、`a265415`（Frontend）、`66c6e11`（Sidecar）
  - 38/38 pytest 绿，端到端 smoke 抓到 113 条 HN 故事
- **v0.2b** ✅ 完成（2026-06-10）：本地 keystore 重构 + UX 打磨 + 全文搜索
  - 范围（跟 ROADMAP 原列的 v0.2b 不一样 —— 实际先做的是基础设施 + 体验补齐，多源留到 v0.2c）：
    - 密钥体系：Tauri 端用本地 AES-256-GCM keystore 替换 `tauri-plugin-keyring`，根除 macOS 启动期 keychain 授权弹窗
    - LLM 提炼：5 个 provider 精简为 2 个（DeepSeek + MiniMax），i18n 同步瘦身
    - 提炼体验：实时蒸馏进度（SSE 流）+ 取消按钮 + 进度条 / 取消 toast
    - 同步体验：sync 异步化 + 跑太久可中途取消（per-source 边界）
    - 搜索：InboxPage 走 SQLite FTS5 全文搜索（中文 prefix match + sanitizer 兜底）
    - 详情页：编号 / #标签 / `**重点**` inline-markdown 渲染
  - 测试：114/114 pytest 绿，32/32 vitest 绿，8/8 Rust keystore smoke 绿
  - 收尾 commit: `8acdf43` (inbox) / `1769463` (sync) / `6239674` (FTS5) / `b8f8ee8` (keystore merge)
- **v0.2c** ✅ 完成（2026-07-10）：多源补齐 + 错误处理，五路 fetcher 全部落地并在本机实测
  - **Bilibili fetcher PoC 已合入**：mid/bvid 两种订阅模式 + CC/AI 字幕合并 + 章节切分，`distillers/bilibili_prompt.py` 专属提炼 prompt；前端 SourcesPage/DetailPanel 已能加 Bilibili 源、嵌入播放器（commits: `fbef1ac` fetcher / `f7db3b7` prompt / `9f2bba8` 接线 / `e95dc50` 前端 / 三个 merge commit）
  - **sidecar 内部拆分**（不在原 roadmap 里，属于顺手的工程债清理）：`app.py` 里的同步 job 编排（并发控制/取消/后台任务）拆到独立的 `pipeline/orchestrator.py`，路由文件从 900+ 行瘦到 500 多行
  - 种子源从 5 个涨到 8 个（新增 3 个 Bilibili AI 资讯 UP 主）
  - 测试：pytest **254/254 绿**（实跑，`--collect-only` 逐文件核对过；此前 ROADMAP/README 写的 175、AGENTS/ARCHITECTURE 写的 222 都是静态计数，且互相矛盾），vitest **28/28 绿**（v0.2b 记的 32 一直是错的）
  - **补做的历史欠账**（这轮全项目复查带出来的，不是新功能）：
    - `i18n/en.json`/`zh.json` 里的 `_keyIndex` 数组（195 条，没有任何代码引用）终于真删了——之前 ROADMAP 一直写着"v0.2b 已清理"，其实一直没删
    - `formatRelativeTime()`（"3h ago" 这种相对时间）之前不管 UI 语言都固定输出英文，违反 AGENTS.md 自己定的"所有用户可见字符串都要过 `t()`"规矩；现在接上 `time.*` i18n key，中文界面显示"3 小时前"
    - `package.json`/`Cargo.toml`/`tauri.conf.json` 的 version 字段（一直是 `0.1.0`，Sidebar 页脚也硬编码 `v0.1.0`）跟 Python sidecar 的 `0.2.0` 对不上——全部统一成 `0.2.0`
    - **严重 bug**：`pipeline/sync.py` 一直用 `fetcher.fetch(source, lookback_days=...)` 调用 fetcher，但 `RSSFetcher`/`HackerNewsFetcher`（以及 registry 里的 `_NoopFetcher`）的 `fetch()` 签名根本不接受这个参数——生产环境里每次同步 RSS/HN 源都会抛 `TypeError`，被 `run_source_sync` 的 `except Exception` 悄悄吞掉、记成 per-source fetch error。8 个种子源里 7 个（除 Bilibili）都受影响。单测没发现是因为 `test_sync.py` 全用接受 `lookback_days` 的 Fake fetcher，从没有测过真实 fetcher 走管线这条路径。现在补上参数、RSSFetcher 真正按 `lookback_days` 算 cutoff，并加了回归测试（`test_rss_fetcher_accepts_lookback_days_kwarg` / `test_hn_fetcher_accepts_lookback_days_kwarg` / 新增 `test_fetcher_registry.py`）
    - `distillers/bilibili_prompt.py` 的 `is_bilibili()` 一直检查 `raw.metadata["source_kind"]`，但两个真实 fetcher（`fetchers/rss.py` / `fetchers/bilibili.py`）打的 tag 其实是 `feed_kind`——"preferred" 的 metadata 检测路径从来没生效过，全靠 URL 里的 `bilibili.com` fallback 兜底，功能上没坏但文档撒谎了。改成检查 `feed_kind`，`test_bilibili_prompt.py` 的 fixture 也同步改名，不再验证一个和生产不一致的假设
    - `src/types/index.ts` 的 `PrismHealth` 缺了 `distillerConfigured` / `dbPath` 两个后端一直在返回的字段——类型声称"跟 models.py 保持同步"，其实一直没有。补齐
    - 又删了 23 个真死的 i18n key（`actions.*` 整个命名空间、`inbox.bilibiliSource`/`syncing`/`distillProgressIdle`、`settings.apiKeyDialog.*`/`setApiKey`/`clearApiKey`、`sources.addDialog.type.*`）——都是早期重构留下的孤儿翻译，代码里没有任何地方引用（含动态 key 拼接）。en.json/zh.json 从 196 key 降到 173，两个文件仍然逐 key 对齐
  - **YouTube fetcher + 错误重试/速率限制**（见下面 v0.2c 清单；设计稿在 `docs/design/`）。新增 pytest：`test_retry.py`（重试矩阵/backoff/Retry-After/throttle）、`test_youtube_fetcher.py`（纯函数 + 三模式 + 契约 + prompt 集成）、`test_sync.py` 追加 FetchError 记账/冷却/真实 RSSFetcher 走管线
  - **Podcast / arXiv fetcher、优雅关闭、Vite setApiKey 修复**（见下面 v0.2c 清单）；Rust 侧 sidecar.rs 的改动已过 `cargo check --all-targets` + `cargo test`
  - **收尾验证**（2026-07-10，全部在本机实跑，非静态计数）：见下面「v0.2c 收尾验证」小节——三个真实缺陷在这一步才暴露出来

## v0.1 — Hello Prism ✅

- [x] Tauri 2 壳工程
- [x] React + TS + Vite 前端骨架
- [x] Python FastAPI sidecar（内存假数据）
- [x] 三栏布局（侧栏 + 内容区 + 详情区）
- [x] 路由（Inbox / Knowledge / Sources / Settings）
- [x] 假数据端到端跑通
- [x] 端到端冒烟测试 (`npm run smoke` / `pwsh scripts/smoke.ps1`)
- [x] 图标（替换占位）
- [x] 暗/亮主题切换
- [x] i18n 英文/中文切换

## v0.2a — 数据层 + RSS + DeepSeek 提炼 ✅

最小可用产品。抓真实内容 + 真实提炼 + 真正能用。

- [x] SQLite 持久化（aiosqlite；sqlite-vec 已在 v0.5 随语义搜索启用）
- [x] 通用 RSS fetcher（feedparser + httpx，含 retry / HTML strip / lookback window）
- [x] Hacker News fetcher（Algolia API，5 个关键词池去重）
- [x] 5 个种子源：HN + Simon Willison + OpenAI + DeepMind + Hugging Face
- [x] DeepSeek 提炼 pipeline（litellm 抽象，标题/摘要/关键点/标签全部翻译为中文）
- [x] 数据层双语存储（`title_en` / `title_zh` / `summary_en` / `summary_zh` / `tags_zh` / `key_points_zh`）
- [x] APScheduler 调度：每天早上 9 点（Asia/Shanghai）自动跑 + 手动 `POST /api/sync` 触发
- [x] SourcesPage Add Source 按钮接通（创建/删除/启用切换，PATCH /api/sources/{id}）
- [x] InboxPage 顶部 Sync now 按钮（idle/running/success/error 状态机 + toast）
- [x] SettingsPage 配置 DeepSeek API key（经 Tauri command → OS keychain）
- [x] Tauri：API key 走 OS keychain，spawn sidecar 时注入 `DEEPSEEK_API_KEY` env
- [x] pytest 38 个 case（rss 5 + hn 3 + distiller 8 + store 8 + sync 5 + api 9）
- [x] Vitest 7 个 case（Button / InboxPage Sync 按钮 / SourcesPage Add Source dialog）

### v0.2a 已知尾巴（留给 v0.2b / v0.5）

- [x] i18n `_keyIndex` 数组：v0.2a 为兼容 verifier 写的临时数组，5KB 死重量——**这里之前写着"v0.2b 已清理"，其实没清理，一直留到 v0.2c 才真的删掉**（en.json/zh.json 各 195 条，没有任何代码引用它，见下面 v0.2c 清单）
- [x] Vitest 覆盖再加（v0.2b 从 7 case → 32 case，+25）
- [x] `setApiKey` 在 Vite 调试下抛错（被 React Query onError 接住，prod 无影响）——**v0.2c 已修**（见下面 v0.2c 清单：非 Tauri 路径剥掉 `apiKey` + console.warn）。这个复选框在 v0.2c 收尾后仍未打勾，2026-07-10 补上

## v0.2b — 基础设施重构 + UX 打磨 ✅

实际交付的 v0.2b 不再是"多源补齐"（那一坨挪到 v0.2c），而是一轮**先打地基**的迭代：把 v0.2a 留下的密钥痛点干掉、把交互体验补到能用的水位、把全文搜索这个高频需求先做了。

- [x] **密钥体系重写**：Tauri 端用本地 AES-256-GCM keystore（`~/.prism/keystore.json` + 0600 master key）替换 `tauri-plugin-keyring`，根除 macOS 启动期 keychain 授权弹窗；默认读路径只能查 `{configured: bool}`，明文 key 只在用户主动点"眼睛"按钮时经 `reveal_llm_key` 短暂交给渲染进程；active provider 切换走 `sidecar::restart()` 刷新 env（`b8f8ee8`）
- [x] **LLM provider 瘦身**：5 个 → 2 个（DeepSeek + MiniMax），i18n / 测试 / 注册表同步精简（`428e47d`）
- [x] **提炼实时进度**：SSE 流 + 进度条 + 取消按钮 + 取消 toast，蒸馏中改 key 不卡（`51c91a8` / `5a29e1d`）
- [x] **同步可取消**：sync 异步化 + per-source 边界检查点，长跑可中断（`1769463`）
- [x] **全文搜索**：SQLite FTS5 索引 + 前端 search 框，~5ms 命中；含 CJK prefix + FTS5 语法 sanitizer（`6239674` / `8acdf43`）
- [x] **详情页打磨**：编号 / `#标签` / `**重点**` inline-markdown 渲染（`8acdf43`）
- [x] **Vitest 覆盖扩展**：7 → 32 case（+ 25 个新 case）
- [x] **测试**：114/114 pytest、32/32 vitest、8/8 Rust keystore smoke

## v0.2c — 多源补齐 + 错误处理 ✅

- [x] **Bilibili fetcher PoC**（mid/bvid 两种模式 + CC/AI 字幕合并 + 章节切分专属 prompt + 前端接入）——原计划里没写这条，是实际先做的
- [x] **YouTube fetcher**（yt-dlp + 字幕提取；设计稿 `docs/design/youtube-fetcher.md`）：channel/video 两模式对齐 Bilibili 的 mid/bvid；字幕四级优先（人工 zh → 人工任意 → 自动 zh → 自动 en），json3 → 共享 `fetchers/_subtitle.py` 的 `[CC]/[AI]` 行格式；`lookback_days` 真正生效（upload_date 可靠，列表倒序遇过期即停）；`bilibili_prompt` 泛化为按 `feed_kind` 插值平台措辞（B 站输出逐字不变），`should_use_bilibili_prompt` 扩到 `feed_kind in {bilibili, youtube}`；前端 SourcesPage badge/URL 解析 + DetailPanel youtube-nocookie 播放器 + i18n（en/zh 各 +5 key，逐 key 对齐）
- [x] **错误重试 + 速率限制**（设计稿 `docs/design/retry-and-rate-limit.md`）：
  - 请求级：`fetchers/_retry.py::retry_async`（429/5xx/超时才重试，jitter ±20%，尊重 Retry-After 封顶 30s）+ `HostThrottle` per-host 最小间隔（bilibili 1.0s / youtube 1.5s / 默认 0.2s）；RSS/HN 的手写重试循环收编
  - 源级契约翻转：fetcher 从"绝不 raise"改为"整源失败 raise `FetchError`（带 `retryable` + `partial_items`），单条失败跳过"——`sources.last_error` 从此真正工作（旧契约下 fetch 全挂和"今天没新文章"不可区分，`lookback_days` 签名 bug 正是靠这个机制藏了那么久）
  - 调度级：meta 表存 `fail_streak:{id}` / `retry_after:{id}`，冷却 min(2^n, 24) 小时（non-retryable 直接 24h）；每日 9 点 job 跳过冷却中的源；新增每小时 :30 补跑 job 只挑「失败且过冷却」的源；手动 Sync now 无视冷却；fetch 失败不消耗 first-sync 宽窗口
  - 顺手删掉死配置 `FETCH_INTER_SOURCE_SLEEP_SEC`（定义于 config.py 但全项目无引用）
- [x] **Podcast fetcher**（RSS 变种）：继承 `RSSFetcher`（下载/重试/lookback/FetchError 契约全复用，`_entry_to_raw` 钩子是本轮为此抽的），enclosure → `metadata.audio_url`、`itunes:duration` → `duration_sec`（三种时长形态都认）、episode/season 带上；show notes 做蒸馏正文（转写留给未来 whisper 集成）
- [x] **arXiv fetcher**：新增 `SourceKind.arxiv`（kind 列是 TEXT，无迁移）；export.arxiv.org Atom API，`config_json.categories`（默认 cs.AI/cs.LG/cs.CL）或原生 `query`；submittedDate 倒序 + lookback 截断；throttle 对 arxiv.org 设 3s 间隔（API 条款）；非法 categories 是 `FetchError(retryable=False)` config 错误；前端 kind 下拉 + URL 框兼作分类输入（逗号分隔）
- [x] **顺手**：`blog` kind 从 noop 改为路由到 `RSSFetcher`（blog 源本来就是一条 RSS feed）
- [x] **X fetcher（bridge-RSS PoC）**：选型结论——X 没有免费/稳定/无鉴权的 timeline 接口（FxTwitter 只服务单条推文、无 timeline；无鉴权抓取太脆弱），所以 PoC 走 **bridge-RSS**：X 源指向自托管 RSSHub `/twitter/user/:handle` 或 Nitter RSS，`XFetcher` 继承 `RSSFetcher`（跟 Podcast 一个套路），只做 X 专属三件事——handle/URL 归一化（`@handle`/`x.com/handle`/直接 feed URL）、tweet id+handle+RT/回复元数据（`feed_kind="x"`/`content_type=post`）、短文本专属 distill prompt（`distillers/base.py` 里按 `feed_kind=="x"` 分支，避免长文模板把一条推文注水）；`resolve_feed_url` 对缺 bridge 的配置报 `FetchError(retryable=False)`；registry 接入 `SourceKind.x`，前端 SourcesPage kind 下拉/badge/URL 解析（`feed_url`）+ i18n（en/zh 各 +2）。新增测试 `test_x_fetcher.py`（14 case：handle 解析矩阵/feed-url 解析/status 解析/元数据富化/RT 分类/lookback+错误契约/prompt 路由）+ registry `test_x_source_gets_x_fetcher`。**纯解析逻辑已在沙箱跑过验证；httpx/respx 相关的 fetch 流程待本机 pytest**。FxTwitter 之后可作单推富化层叠加
- [x] **Tauri：`Apply & Restart Sidecar` 按钮**：新增 `sidecar::restart_sidecar` command（后台 fire-and-forget kill+respawn，复用既有 `restart()`），lib.rs 注册；`api.ts::restartSidecar`（Tauri 内 invoke，浏览器 dev no-op + warn）；SettingsPage Sidecar 卡片加按钮 + `useMutation`（成功后等 1.5s 再 invalidate health 反映新进程）+ 错误提示；i18n en/zh 各 +4。**Rust 侧本机需 `cargo check`（沙箱无 cargo）**
- [x] **scheduler / sidecar 优雅关闭**：Python 侧 lifespan shutdown 顺序改为 stop scheduler → `orchestrator.drain_inflight()`（给所有 in-flight job 打 cancel 标记，等它们在 per-source 检查点停下并落盘部分进度，宽限 `PRISM_SHUTDOWN_GRACE_SEC`=4s）→ close_db；Tauri 侧 `kill_existing_child` 在 SIGTERM 后轮询 `try_wait` 最多 5s（刻意大于 Python 的 4s）才硬杀，空闲时 sidecar 秒退不拖慢退出。注意：「跑完当前源再停」就是设计目标——等一次完整 distill run（可能几分钟）不现实
- [x] **Vite 调试下 `setApiKey` 抛错修复**：根因是浏览器 dev 路径把 `apiKey` 原样 POST 给 sidecar，而 sidecar 设计上 400 拒收（key 不过 HTTP）——`api.ts` 注释声称"不发 key"但代码发了。修复：非 Tauri 路径剥掉 `apiKey` + console.warn 说明 key 只能在 Tauri 壳里存；`reveal_llm_key` 的裸 `invoke` 也补了 `isTauri()` 守卫
- [~] **Playwright E2E（前端层已跑绿，Tauri-shell 层留待 WebdriverIO + `@wdio/tauri-service`，macOS 上 tauri-driver 不可用）**：`playwright.config.ts` + `e2e/`（`mock-sidecar.ts` 把 sidecar HTTP 契约全 mock 掉，hermetic、无需 Python/无需 key）+ `test:e2e` script + `@playwright/test` devDep + README。`smoke.spec.ts` **5/5 绿**（本机实跑）：inbox 渲染 / manual sync toast / add-source 建 X 源 / settings 版本+restart 按钮 / **中文 UI 下渲染 `titleZh`**（收尾时新增，见下）。**重要 scope 说明**：Playwright 挂不上 Tauri 的原生 webview（WKWebView/WebView2 无 CDP），所以这层只跑浏览器里的 React UI（`isTauri()=false` 走 HTTP fallback），keystore/`invoke`/`restart_sidecar` 这些壳内路径**没覆盖**。真正的壳级 E2E（真 invoke、AES keystore、sidecar spawn）需要 WebdriverIO + `@wdio/tauri-service`（macOS 无 WKWebView WebDriver，原版 tauri-driver 只支持 Win/Linux，见「仍未覆盖」）——列为后续
- [x] **顺手做的工程债**：`app.py`（900+ 行）里的同步 job 编排逻辑拆到 `pipeline/orchestrator.py`，路由文件瘦身；`AGENTS.md`/`README.md`/`docs/ARCHITECTURE.md` 里过期的测试数字、目录树、provider 数量、种子源数量一并同步
- [x] **i18n `_keyIndex` 真正删除**（195 条死数组，ROADMAP 之前误报"已清理"）+ `formatRelativeTime` 接入 `t()`，不再固定输出英文
- [x] **version 字段统一**：`package.json`/`Cargo.toml`/`tauri.conf.json`/Sidebar 页脚从 `0.1.0` 对齐到 Python sidecar 已经在用的 `0.2.0`

### v0.2c 收尾验证（2026-07-10）

之前所有 v0.2c 的实现都是在**没有 PyPI / npm registry / cargo** 的沙箱里写的，测试数字全靠静态数 `def test_`。这轮在本机第一次真跑，暴露了三个静态计数永远发现不了的缺陷：

1. **`tests/test_retry.py::test_jitter_bounds` 挂了**——不是实现的锅，是测试的锅。`10.0 * (0.8 + 0.4 * 1.0)` 在二进制浮点下等于 `12.000000000000002`，严格的 `<= 12.0` 上界必然失败。改成按 `pytest.approx(8.0 + 4.0 * j)` 比较，同时把两个端点都钉死
2. **`cargo test` 从 v0.2b 起就一直是红的**——`0e10250` 给 `LlmConfigResponse` 加了 `key_last4` / `key_length` 两个字段，但 `tests/llm_config_smoke.rs` 里的结构体字面量没同步，整个 test target 编译不过。ROADMAP 之前写的"8/8 Rust keystore smoke 绿"只覆盖了 `keystore_smoke.rs`，`llm_config_smoke.rs` 压根没编译过。补上字段，并**顺手给这两个字段加了 camelCase 断言**——它们正是 SettingsPage 渲染定长掩码要读的 `keyLast4`/`keyLength`，和 `baseUrl` 一样是会被 `rename_all` 回归打穿的双词字段
3. **`npm test` 挂了**——vitest 的默认 include glob（`**/*.spec.ts`）把 `e2e/smoke.spec.ts` 当成单测收走了，它 `import "@playwright/test"` 直接炸在 import 阶段。`vitest.config.ts` 加 `exclude: [...configDefaults.exclude, "e2e/**"]`

另外 Playwright 的 `inbox` case 一跑就挂：它断言中文标题 `一个新的开源大模型发布`，但 `detectInitialLanguage()` 走的是 `localStorage > navigator.language > en`，而 Chromium 默认 locale 是 `en-US`——UI 其实渲染的是 `titleEn`。**这是测试的假设错了，不是 app 的 bug**。修法：`playwright.config.ts` 显式钉 `locale: "en-US"`（否则结果依赖跑测试的机器 locale），`inbox` case 改断言英文标题，另外**新增一个 `test.use({ locale: "zh-CN" })` 的 case 真正覆盖 `titleZh` 路径**——双语标题选择器是核心功能，之前反而没有测到。

**真实端到端验证**（隔离的 `PRISM_DATA_DIR`，没碰用户的 `~/.prism/data.db`；无 API key 所以 distill 跳过）：

- sidecar 起得来，`/health` 返回 `distillerConfigured` + `dbPath`——**印证了 `PrismHealth` TS 类型补的那两个字段确实存在**
- 真跑 `POST /api/sync/src_simon` 打真实 RSS：**30 条新 item，`error: null`，`last_error: None`**。这条路径正是 `lookback_days` 签名 bug 的案发现场（旧代码必抛 `TypeError`）——单测用的是 Fake fetcher，只有真跑才算数
- 真跑新的 **arXiv fetcher** 打 `export.arxiv.org`：**50 条 item，无错**
- 建一个没配 bridge 的 **X 源**验证错误契约：`last_error` 落到了一条**可操作的配置错误**文案；`_meta` 表里 `fail_streak=1`、`retry_after` 正好是 **+24h**（non-retryable → 24h，符合设计）；而 `first_sync_done` **只对成功的源写入**，失败的 X 源没写——印证了"fetch 失败不消耗 first-sync 宽窗口"
- **优雅关闭**：空闲时 SIGTERM **0.23s** 退出；在 10 源全量 sync 跑到一半时 SIGTERM，**3.87s 内 drain 完退出**（Python 宽限 4.0s < Tauri SIGKILL 5.0s，实测顺序成立），日志有 `job ... cancelled` + `all in-flight sync work drained cleanly`，DB 里那条 job **`status=cancelled` / `items_new=113` / `sources_done=1/10` / `finished_at` 已写**——部分进度确实落盘了，没有留下永远 `running` 的孤儿 job

**真实 distill 端到端验证**（补做于 2026-07-10，用用户已配置的 MiniMax key）：

- 从 `~/.prism/keystore.json` 解出 `minimax` key（AES-256-GCM + AAD `prism-keystore-v1`，GCM 认证通过顺带证明 keystore 未损坏），按 `sidecar.rs` 的 env 契约注入 `MINIMAX_API_KEY` / `MINIMAX_API_BASE` / `PRISM_ACTIVE_PROVIDER`
- `/health` → `distillerConfigured: true`；`POST /api/distill/redistill?batch_limit=2` → **`distilled: 2, failed: 0, key_invalid: false`**，两次真实 LiteLLM → MiniMax-M3 调用，约 25s
- 产出完整落库：`title_zh` / `summary_zh` / 5 条 `key_points_zh` / 5 个 `tags_zh`
- 顺带验了 **distill → FTS5** 链路：搜索「定价」（只出现在 `summary_zh`/`tags_zh`）精确命中刚提炼的那条
- **刻意只跑 2 条**（`batch_limit`），没必要为验证烧掉 193 条 backlog 的 token。仍在隔离的 `PRISM_DATA_DIR` 里跑，用户真实 `~/.prism/data.db` 只读未写

这一轮带出的两个小问题（都不影响功能，已修）：

- 启动 banner 打 `base_url=None`，但 env 覆盖其实生效了——那行直接回显 `active_provider.json` 的 `base_url` 字段，而真正的解析在 `distillers/minimax.py`（`explicit > env > default`）。新增 `settings.resolve_base_url()` 让 banner 报**生效值**，配 4 个回归测试钉死优先级
- `package.json` 的 `dev:keychain-check` 同时引用了 `--test keychain_smoke` 和 `--example dev_keychain_check`，**两者都不存在**（v0.2b keystore 重写时测试改名成 `keystore_smoke.rs`，example 目录压根没建过）——这个 script 从 v0.2b 起跑必然失败。改成 `dev:keystore-check`，指向真实存在的 `keystore_smoke`

**第二轮补验**（2026-07-10 晚，把上一轮"仍未覆盖"清单里能收的都收了）：

- ~~`GET /api/sync/{job_id}` 运行中返回 `sourcesTotal=0`~~ **已修**：`create_job` 新增 `sources_total` 参数（四个调用点建 job 时都已知源数量），运行中轮询从此返回真实 done/total；orchestrator 本来就每源调 `update_job_progress`，缺的只是建行时的 total。加 store 回归测试防 `update_job_progress` 把 total 打回 0。**真实 API 上验证过**：sync 进行中 `"sourcesTotal":1`
- ~~distill 的 `key_invalid` 失败路径~~ **已实测**：用假 key 启动 sidecar → `redistill?batch_limit=3` → `key_invalid: true, distilled: 0`，一次认证失败即提前停批（不烧后续调用），错误文案可操作，item 无半写行（pending 数不变）。顺带验证了 `resolve_base_url` 修复后 banner 报生效值
- ~~Bilibili / YouTube / Podcast 实网抓取~~ **已实测**（隔离 DB）：
  - Bilibili（智东西）：第一次撞上真实 **412 反爬** → `FetchError` 落 `last_error`、`fail_streak=1`；手动重试成功 **20 条**、`fail_streak` 归零、`retry_after` 清空——失败→恢复的完整记账循环被真实网络错误验证
  - Podcast（Lex Fridman feed）：1 条，enclosure → `metadata.audio_url` ✓、`content_type=audio` ✓、`feed_kind=podcast` ✓（该集无 `itunes:duration`/episode 标签，对应字段为空属正常）
  - YouTube（yt-dlp 单视频 `jNQXAC9IVRw`）：1 条，`duration_sec=19` ✓、`feed_kind=youtube` ✓、`subtitle_lang`/`subtitle_kind` 元数据在 ✓

**仍未覆盖**（诚实记账）：

- **Tauri 壳内路径**：`invoke`、AES keystore、sidecar spawn、`restart_sidecar` 按钮的真实点击。**选型已查证（2026-07）**：原版 `tauri-driver` 只支持 Windows/Linux——Apple 不为 WKWebView 提供 WebDriver，本项目开发机是 macOS，此路不通。正路是 **WebdriverIO + `@wdio/tauri-service`**（经 `tauri-plugin-wdio-webdriver` 在 app 内嵌 WebDriver server，原生支持 macOS，无需 CrabNebula 付费 key）。剩实施：加插件（注意用 feature/cfg 门控出 release 包）+ wdio 配置 + 壳级 smoke spec——独立一轮做
- **distill 的 JSON 解析兜底**（全角引号救援等）：`key_invalid` 已实测,但要让真实 LLM 确定性地吐坏 JSON 不可行,这条只能靠单测钉住
- **YouTube channel 模式 / Bilibili 字幕合并的实网路径**：这轮实测的是 YouTube 单视频 + Bilibili 视频列表;channel 列表倒序截断、CC/AI 双轨合并这些分支在真实数据上仍未跑过

## v0.3 — Agent 接口 ✅

- [x] **MCP server（stdio 模式）**：`prism_sidecar/mcp_server.py` + `prism-mcp` 入口（2026-07-10；写工具 2026-07-11）。起步是只读切片——复用 sidecar 的 `init_db()` + `store.py` 读函数（零查询重复，FTS 索引由幂等迁移保证），只读性在工具层保证；**app 不用在跑**，`prism-mcp` 进程自己开 SQLite（WAL 跨进程一写多读）。官方 `mcp` SDK pin `>=1.28,<2`（2.0.0b1 有破坏性改名）。stdout 是协议信道，日志全走 stderr。接入：`claude mcp add prism -- uv --directory .../python run prism-mcp`
- [x] **read / search 工具**：`prism_search`（FTS5 排名，垃圾 query 前置拒绝——`store.list_items` 的静默回退对 inbox 正确、对 Agent 是坑）/ `prism_recent_items` / `prism_get_item`（缺失 → `ToolError`）/ `prism_list_sources`；列表工具返回 REST camelCase 形状的精简子集（省 token），get_item 全量
- [x] **subscribe / manage 工具**（写操作，2026-07-11）：`prism_subscribe`（建源,**早期配置校验**——复用各 fetcher 自己的校验器 `arxiv.parse_categories`/`x.resolve_feed_url`/`youtube.parse_*_ref`/bilibili mid|bvid，坏配置当场 `ToolError` 而非下次 sync 才悄悄失败，比纯 passthrough 的 `POST /api/sources` 强）+ `prism_set_source_enabled`（可逆停用）。**刻意不做删除**——删源 cascade 删所有条目,Agent 一次调用的不可逆数据丢失,停用即可。直连 DB 写（`store.create_source`,保住 app 不用在跑）;`init_db` 加 `busy_timeout=5000` 防跨进程写并发 `SQLITE_BUSY`
- [x] **Webhook：外部 Agent 订阅特定标签 / 源**（2026-07-11）：schema v4 新增 `webhooks` 表（纯新增,无 rebuild）;MCP 注册 `prism_register_webhook`(url/source_id?/tag?,返回 HMAC secret **仅一次**)/`prism_list_webhooks`(secret 掩码 last4)/`prism_set_webhook_enabled`;sidecar 侧 `webhooks.py` 在 `run_source_sync` 成功后 `dispatch_for_items`——按 source_id 且/或 tag(∈tagsZh)匹配,POST 带 `X-Prism-Signature: sha256=<hmac>`,超时/失败 bump fail_streak、到 `PRISM_WEBHOOK_MAX_FAILS`(10)自动停用。**投递绝不破坏 sync**(每个独立 try/except + dispatch 再包一层)。**SSRF 守卫**(最高护理):只认 http(s),阻断 loopback/私网/link-local(含 169.254.169.254 metadata)/reserved/multicast,注册时 + 投递前各解析校验一次(挡 DNS rebinding)
- [x] **Skill bundle**：`skills/prism-knowledge-base/SKILL.md`——教 Agent 用 prism_* 工具的判断力(discover→search→drill in + manage + notify、每种 kind 的 subscribe config 形状、webhook 一次性 secret 流程、何时确认写操作),description 写到不点名 Prism 也能触发。**SKILL.md 本身就是可移植的 Agent Skills 开放标准**(Anthropic 起草),frontmatter 加了 `version`/`agents` 标注适配的 runtime
- [x] **OpenCode 接入**：`skills/prism-knowledge-base/opencode.jsonc`——`mcp.prism`(type=local,`uv … run prism-mcp`)注册同一个 stdio server + `instructions:["…/SKILL.md"]` 复用同一份指引(同文件,不同外壳)。

## v0.4 — 跨平台打包（进行中）

- [x] **Python sidecar 打包（PyInstaller）**（2026-07-11）：`scripts/build-sidecar-bin.sh`
  用 PyInstaller `--onefile` 把 sidecar 冻成自包含二进制(~77MB,内含解释器 + 全部依赖),
  终端用户不再需要 uv/Python。惰性导入 + 带数据文件的重依赖靠 `--collect-all`
  litellm/yt_dlp/bilibili_api/uvicorn,动态 `uvicorn.run("…app:app")` 靠
  `--collect-submodules prism_sidecar` 兜住。**冻结验证抓到一个真 bug**:litellm 经
  tiktoken 数 token,tiktoken 的编码(cl100k_base)走 `tiktoken_ext` 命名空间包 + entry
  point 发现,PyInstaller 静态分析漏掉 → 真实 distill 才 500;补
  `--collect-all tiktoken` + `--hidden-import tiktoken_ext[.openai_public]` +
  `--copy-metadata tiktoken` 修好。冻结二进制在 `env -i`(无 venv)下实测:health + 真实
  RSS 30 条 + 真实 MiniMax distill 2/2
- [x] **macOS 打包（DMG，未签名，arm64）**（2026-07-11）：`tauri.conf.json` 加
  `externalBin: ["binaries/prism-sidecar"]`,`sidecar.rs::build_command` 加
  dev/prod 分支(`resolve_bundled_sidecar()`:`PRISM_SIDECAR_BIN` env 或 `current_exe()`
  旁边的 `prism-sidecar`,找不到回落 `uv run`——env 注入/tree-kill 全不动)。
  `npm run package:mac`(冻结 + `tauri build`)出 `Prism.app` + `Prism_0.5.0_aarch64.dmg`
  (80MB),冻结 sidecar 落在 `Contents/MacOS/prism-sidecar`
- [ ] **universal binary**：native wheel(uvloop/httptools/pydantic-core/aiosqlite)分架构,
  PyInstaller 出不了 universal2;需 CI 分别 arm64/x86_64 冻结再 `lipo` 合并。当前只出 arm64
- [x] **代码签名 / 公证**：**不做（暂缓）**——无 Apple Developer ID($99/年)。分发包**未签名**；
  macOS 15 Sequoia 起「右键→打开」绕过已被移除，首次打开走 **系统设置 → 隐私与安全性 →
  「仍要打开」**，或 `xattr -dr com.apple.quarantine Prism.app`(见 README)
- [ ] **Windows 打包（MSI / NSIS）**：需 Windows 机或 GitHub Actions。
  `externalBin` + `resolve_bundled_sidecar` 的 `.exe` 分支已就绪,只差在 Windows 上跑冻结 + 打包
- [ ] **MCP server 打包**：`prism-mcp` 本切片未冻结(agent/power-user 路径);后续可加第二个
  externalBin 或给冻结二进制加子命令
- [x] **冻结包内的 sqlite-vec**(v0.5 带出,2026-09-15 补):语义搜索靠 sqlite-vec 的可加载
  扩展(vec0.dylib)。PyInstaller 只收走 `sqlite_vec/__init__.py`(普通 import),不会收旁边的
  `vec0.dylib`(纯包数据,没有任何 import 指向它)——分发版里 `vec_available()=False`、
  语义搜索静默回落 FTS。修复:`build-sidecar-bin.sh` 加 `--collect-all sqlite_vec`,dylib
  随包进冻结产物。**实测**:冻结二进制 `env -i`(无 venv)+ 隔离 `PRISM_DATA_DIR` 启动,
  启动日志 `sqlite-vec loaded; semantic search enabled`,`/api/search/status` 返回
  `"vec_available": true`(embeddings 未配 key 属预期,那是 API 层不是 dylib 层)
- [ ] **自动更新（tauri-plugin-updater）**：需托管 release 端点 + 更新签名密钥对

## v0.5 — UX 完善 ✅

- [x] **键盘快捷键（⌘K 命令面板）**（2026-07-12）：新增 `src/components/CommandPalette.tsx`——
  全局覆盖层，⌘K / Ctrl+K 唤起（TopBar 里那个一直是装饰的 `⌘K` 角标现在是真按钮了），
  空 query 是命令菜单（前往 4 个页面 / 切换主题 light·dark·system / 切换语言 en·zh），
  输入即变搜索（信息源按名过滤 → 跳转筛选收件箱；条目走 sidecar FTS5 → 打开详情）。
  上下键 + 回车 + Esc + 点击外部关闭。**不引第三方库**（cmdk 之类）——UI kit 本来就全是
  手写原语，面板就一屏列表 + 键盘逻辑。open 状态放 Zustand（`commandPaletteOpen`），
  因为快捷键监听、TopBar 角标、面板自身三处都要读写它。
  **实现中抓到一个真 bug**：主题动作原先走 `useTheme()`，但它把 `applyTheme` 放在
  `useEffect` 里，而面板「跑动作 → 立即 onClose 卸载」发生在同一 tick，卸载的组件那个
  effect 根本不会 commit，主题切换被丢掉（语言没事——`i18n.changeLanguage` 是同步调的）。
  改成直接调 `lib/theme` 的全局 helper（DOM class + localStorage，同步、不依赖组件生命周期）。
  加了回归测试钉住这条。测试：vitest +8（含卸载后主题仍生效的回归）、Playwright e2e +2
  （⌘K 开→导航→Esc 关；换页后 FTS 搜条目并跳转）。本机浏览器实跑验证过主题/语言/导航三条动作。
- [x] **标签 / 收藏夹管理**（2026-07-12）：**收藏（starred）其实早就有了**——DetailPanel 的
  星标/归档按钮 + 收件箱「已收藏」筛选自 v0.2a 就在跑，`status` 是一维的。所以这片的真活是
  **用户自定义标签**（distiller 自动出的 `tags_zh` 用户改不了）。后端：schema v5 新增
  `item_tags(item_id, tag)` 表（纯新增，`items` ON DELETE CASCADE 连带清标签）；
  `store` 加 `add/remove/list_user_tags`（带计数）+ 标签校验（去空白、拒控制字符/超 50 字）+
  `list_items(tag=…)` 过滤（FTS 与非 FTS 两条路径都接）；`KnowledgeItem.user_tags` 用
  相关子查询 `group_concat(tag, char(31))` 一次带出；路由 `POST/DELETE /api/items/{id}/tags`
  + `GET /api/tags`。前端：DetailPanel「我的标签」区（加标签输入框 + 可删 chip）、收件箱筛选栏
  新增「标签」区（列出标签 + 计数 + 点击筛选 + 「全部标签」清除）、store 加 `tagFilter`。
  测试：pytest +18（store 幂等/级联/校验矩阵/tag 过滤含 FTS 路径 + api 200/400/404）、
  vitest +6（DetailPanel 加/删/校验 + 收件箱标签栏筛选）。**本机接真实 sidecar 实跑验证**
  （隔离 DB、真跑 30 条 RSS）：加标签→`GET /api/tags` 计数对、点标签把收件箱从 30 条筛到 2 条、
  DetailPanel chip + 删除 × 都渲染正常。未加 Playwright e2e——mock-sidecar 不真过滤，真 sidecar
  的实跑比 mock e2e 更有说服力。
- [x] **sqlite-vec 接入（语义搜索）**（2026-07-13）：用 **MiniMax embeddings（embo-01，1536 维）**
  给蒸馏后的条目做向量索引，收件箱可切「关键词（FTS5）↔ 语义（KNN）」两种搜索。
  **选型前先探清了两个真实风险**：① sqlite-vec 是可加载扩展——本机 sqlite3 允许
  `enable_load_extension`，aiosqlite 也能 `load_extension` + 跑 vec0 KNN（都实测过）；
  ② MiniMax embeddings **不是 OpenAI 兼容**（litellm 无 handler），实测其 API 是
  `{model, texts, type}` → `{vectors, base_resp}`，`type` 区分 db/query 两种投影（非对称检索），
  所以直接 httpx 调，不走 litellm。后端：`embeddings.py`（embo-01 客户端 + 可用性判断）、
  `db.py` 启动时**尽力加载** sqlite-vec（加载失败 → `vec_available()=False`、语义搜索关闭、
  照常跑 FTS，绝不阻塞启动）+ 建 `items_vec` vec0 表、`store.py`（`upsert_item_vector` /
  `semantic_search` KNN 关联 items+user_tags+过滤 / `items_missing_vectors`）、`search.py`
  编排（`reindex_missing` 批量补索引 + `embed_item` 蒸馏后自动索引 + `semantic_search`）、
  路由 `GET /api/search/status`、`POST /api/search/reindex`、`GET /api/search/semantic`。
  蒸馏成功后**顺手自动嵌入**（best-effort，无 key/无 vec 时静默跳过），存量条目走 reindex 补。
  前端：收件箱筛选栏「搜索」区加关键词/语义切换（仅在可用时出现）+ 待索引数量的 reindex 按钮，
  store 加 `searchMode`，语义模式 + 有 query 时走 `/api/search/semantic`，否则回落 FTS。
  测试：pytest +8（fake embedder + **真 sqlite-vec** vec0 KNN：reindex/排序/过滤/不可用降级 + api）、
  vitest +4（切换显隐/reindex/语义 vs 关键词路由）。**本机接真实 MiniMax key 实跑**（隔离 DB）：
  ① 直接嵌入 8 条不同主题、4/4 主题查询都把预期条目排第一（「大模型…」→ 大语言模型，
  「汽车与芯片」→ 自动驾驶芯片，语义质量过关）；② 起真 sidecar + 浏览器：语义切换出现、
  切到语义搜「语言模型和自然语言」→ 大语言模型条目排第一（与日期序不同，确认语义排序真生效），
  network 确认命中 `/api/search/semantic 200`。
- [x] **通知（重要源更新推送）**（2026-07-13）：**收藏其实早有**，这条做的是「后台同步抓到
  新内容 → 系统通知」。前端不跑调度，所以要有个信号让 webview 知道后台/定时同步完成了：
  后端加 `GET /api/sync/jobs`（按 run 聚合的 `sync_jobs`，不是 per-source 的 `sync_log`——
  一次同步一条通知，不是每源一条；声明在 `/api/sync/{job_id}` 之前免得 `jobs` 被当成 job id）。
  Tauri：加 `tauri-plugin-notification`（Cargo + lib.rs `.plugin(init())` + capability
  `notification:default` + JS `@tauri-apps/plugin-notification`），`cargo check` 过。
  前端：`lib/notifications.ts`（Tauri 插件路径 + 浏览器 `window.Notification` 兜底 + 权限请求，
  插件懒加载所以浏览器 dev 不会误载）、`useSyncNotifications` hook（挂在 AppLayout，开启后轮询
  jobs、挂载时把当前最新 job 记为「已知」避免为历史误报、之后出现更新的 done job 且 `itemsNew>0`
  就发一条——**跳过用户手点的 Sync now**（已有 in-app toast，store 记 `lastManualJobId`）、
  关掉后忘掉种子）、Settings 加「通知」卡片开关（开启前先请求权限，拒绝则保持关 + 提示）。
  测试：pytest +1（`list_recent_jobs` 排序）、vitest +7（hook 的 5 个决策分支:种子不报/新条目报/
  跳过手动/无新条目不报/关闭时不轮询 + Settings 开关授权/拒绝两路）。**验证**:`cargo check` 过、
  jobs 端点 HTTP 200、浏览器实跑确认通知卡片渲染 + 点开关走 `Notification.requestPermission()`
  被拒 → 开关保持关 + 红字提示(兜底路径实测)。**真实 OS 通知投递**(Tauri 插件 `sendNotification`)
  跟 keystore/invoke 一样是壳内路径,需 `tauri dev`/打包版才能实测——记为已知限制。
