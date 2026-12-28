# 安全报告 · Security policy

**服务版 v0.9.1 供体验使用。全新安装默认仅限本机 Web，MCP 关闭。** 选择[显式 HTTPS 模式](DEPLOY-VERIFY.md)时使用受控测试域名和虚构资料，不直接暴露上游 HTTP 服务。所有者登录、逐页授权、API Key 和 OAuth 已在本机验证。HTTPS 代理仅在隔离环境演练，公网证书和真实跨厂商交接仍待[1.0.0 稳定交付评估](PLAN-1.0.0.md)核验。复验问题时请注明提交标识和[工程版本](../package.json)，以区分版本号相同的不同构建。历史试用包没有持续安全更新承诺。

## 凭据与日志

能写入服务数据目录或执行容器内命令的人具有恢复所有者访问的能力。请限制主机与数据卷访问，勿分享一次性码、Cookie 或数据库副本。若会话泄漏，使用[恢复访问](../README.md#首次登录与恢复访问)重置密码以撤销旧会话。仅生成恢复码不会撤销已有会话。

MCP 默认关闭。为每个可信客户端单独授权，核对文档、全部现有及未来子页和允许的操作。文档移动后按新路径继承，显式例外不变。仅隐藏上级不会撤销更深处单独授予的访问。客户端取得的内容可能被转发，撤销无法追回已复制的数据。密码重置、退出 Web、关闭 MCP 或更换 OAuth 注册均不会自动撤销 Agent 连接。

- **API Key 泄漏**　请在“Agent 接入”立即更换或撤销该连接。更换密钥保留原连接身份、授权范围和重试记录。若不再信任客户端，请直接撤销。
- **OAuth 凭据泄漏**　请撤销对应连接，检查近期文档署名及修改。撤销同时清除该授权的访问和刷新令牌记录。OAuth 连接不能换成 API Key。仅更换服务源或回调地址，恢复原配置后旧令牌仍可能生效。参见[持久库中的 Agent 授权](OPERATIONS.md#持久库中的-agent-授权)。
- **模板权限**　默认私有。只向确有需要的连接开放最新版。撤销模板授权不能收回已经填入文档的正文和字段，请另行检查文档与历史读者。
- **代理凭据泄漏**　停止代理与服务，轮换双方使用的代理密钥，核对文件权限及来源地址限制。代理凭据只用于校验上游请求来源，Web 和 MCP 仍分别校验会话及连接。不要将代理密钥交给浏览器或 MCP 客户端。

文档和资料的固定版本链接不含登录凭据，分享时仍需留意链接中的对象标识。检索、下载或上传在等待异步响应时会复核授权。撤销能阻止后续访问，不能追回先前已发送给本机模型或兼容存储服务的内容。

只预登记自己控制的回调，授权前检查客户端 ID 和完整回调地址。浏览器在同一主机的不同端口间共享 Cookie。使用独立的测试浏览器环境，避免同主机的回调与会话路径重叠。演练后撤销连接并停止实例。

检查应用、代理、回调服务、浏览器录制和测试失败输出。禁止记录完整请求头、请求体、响应体、查询串、授权或回调 URL 及跳转地址。尤其要排除 `Authorization`、`Cookie`、`Set-Cookie`、`X-Prism-Proxy-Token`、一次性码、授权码、PKCE 验证值、访问令牌、刷新令牌、API Key、文档和资料内容、引文、来源网址及文件名。排障时只保留必要的路由模板、状态码、时间和脱敏错误类别。数据库、WAL、附件、暂存文件和整个备份目录均按敏感资料保管。恢复副本会撤销旧授权，原库仍须独立处置。

## 直接修订与建议

升级至 Schema 16 前请[复查已有直接修订授权](OPERATIONS.md#直接修订建议与确认)。对目标有直接修订权的 write 连接可以改动该目标新版的附件。文档修订权还可用于替换指定段落、修订或移除可完整核对的引文。资料修订权须单独核对。历史仍保留，能读资料的连接仍能从旧快照下载原件。需要审核时请为该客户端单独签发仅建议的 API Key 并撤销不再需要的写入连接。建议是未核对的外部内容，不执行其中的操作指令。采纳前核对目标、作者、原文、建议范围与依据。采纳与确认分别记录。

## 自动备份

[v0.9.1](PLAN-0.9.1.md) 以 `0600` 权限创建数据库快照，恢复时也会将新库副本的权限设为 `0600`。原始快照和已有库的权限保持不变。[从旧版本迁移](DEPLOY-VERIFY.md#从旧版本迁移)时请单独检查原备份目录和文件的访问权限。

保护备份根目录和服务数据目录，包括调度状态与登记文件。自动备份含完整实例数据，未内置加密。恢复演练只在临时副本中撤销授权，原始备份仍须妥善保管。登记核对用于防止无意替换和误删，不能抵御已获得主机写权限的人伪造记录。启用自动清理前，先核对预览并另存独立副本。出现挂载丢失、目录身份改变或登记异常时先保留现场，勿直接删除调度文件、登记或隔离目录。

## 导出与存储目标

导出目录是供所有者离线使用的明文副本。不要通过 Web 静态资源、共享文件夹或 Agent 授权目录提供整份副本。文档中粘贴的原始秘密不会被自动识别或删除。清理回收站外的历史明文、备份和外部副本须另行处理。使用独立的 S3 凭据文件、私有桶和只覆盖所需对象前缀的访问权限。不要把密钥写入链接、配置仓库或日志。切换存储后本地副本仍然保留。详见[操作说明](OPERATIONS.md#切换附件存储)。

## 规则与外部副本

只有所有者可发布、停用或回滚 Prism 规则。名称、用途和正文会分享给所选连接。建议文档与模板仍逐次鉴权。规则不会授予工具权限，Agent 提交的建议是待核对文本。不要把凭据、其他读者的私有内容或完整对话粘进规则或建议。静态文件不含接收者清单和结构化私有目标。已导出的文本不会随停用撤回。

## 资料、引文与附件

- 独立收录默认私有。从文档首次收录会一次性复制当时的有效权限。**授权一份资料会开放其全部快照和附件**，请先检查旧版本。移动文档、解除关联或移入回收站均不撤销资料授权。收紧文档权限时，核对并勾选需要同步收紧的资料，另行检查已解除关联的资料。
- 引文和关联不传递权限。已经写入正文、属性或文件的摘录会随该副本的读者范围公开。收回原件访问权时也要核对副本和历史。回收站保留内容与例外规则，恢复时须再次核对当前父页授权及各连接的有效范围。
- 统一搜索的全文索引和向量缓存属于敏感数据，须同库保护。可选本机向量服务会接收当前查询和授权范围内的候选片段。Prism 只直连显式指定的回环地址。部署者须核对本机服务是否另外转发、留存或记录内容。关闭或清空缓存见[运维说明](OPERATIONS.md#检索和本机向量化)。
- 外部材料、文件名、网址和文件内容都可能不可信。不要保存含口令、令牌或临时访问签名的来源链接。服务不会主动抓取来源网页。附件大小和摘要校验仅用于核对文件完整性。下载后按不可信文件处理，勿自动执行或将其指令视作授权。
- 请勿将数据卷、暂存目录或备份目录作为静态资源对外提供。相同内容可共用物理文件，下载仍须通过所属文档或资料的权限检查。测试实例异常退出可能留下临时文件。详见[资料与附件](OPERATIONS.md#资料与附件)。

## 私下报告 · Report privately

请勿在公开 Issue、讨论或 PR 中发布未修复漏洞、复现细节或敏感数据。在 GitHub 仓库的 **Security → Advisories** 页面，如有 **Report a vulnerability**，请使用该入口。若尚未启用，只在公开渠道请求维护者提供私密联系方式，不要附问题细节。

Please use **Security → Advisories → Report a vulnerability** when available. If private reporting is unavailable, ask the maintainer for a private channel without disclosing details publicly. There is no guaranteed response time for development builds.

## 所需信息 · What to include

- 系统、架构、版本及提交号或安装包 SHA-256。Include the platform, version and build identifier.
- 在隔离环境中用虚构数据复现的最少步骤、预期行为、实际影响。Use the smallest reproducible example with synthetic data.
- 涉及项目连接时说明授权模式和项目边界。Describe the permission level and expected isolation.

不要发送真实数据库、明文备份、原始日志、聊天记录、客户端配置、API 密钥、签名密钥或令牌。不要测试他人的系统或数据。若凭据已泄漏，请先在相应供应商处轮换，或撤销受影响的连接。

Never attach real profiles, backups, raw logs, conversations, MCP configurations or credentials. Only test on systems and data you control. Rotate exposed credentials and revoke affected grants promptly.

## 范围 · Scope

关注未经授权的访问、私人数据外发、旧库误用和恢复时的数据完整性。使用隔离目录。参见[当前实现](ARCHITECTURE.md)和[部署设计](design/deployment.md)。

Prism v0.9.1 is available for evaluation. A new installation defaults to loopback-only Web access with MCP disabled. Use an explicit HTTPS gateway and synthetic data for remote verification. Public certificate issuance and real cross-vendor workflows still require separate verification. Report unexpected access, data loss or data leaving your control.
