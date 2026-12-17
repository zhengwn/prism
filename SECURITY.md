# 安全报告 · Security policy

Prism 1.0.0 仍在开发。优先在当前开发版本复验问题，历史试用包没有持续安全更新承诺。

## 私下报告 · Report privately

请勿在公开 Issue、讨论或 PR 中发布未修复漏洞、复现细节或敏感数据。在 GitHub 仓库的 **Security → Advisories** 页面，如有 **Report a vulnerability**，请使用该入口。若尚未启用，只在公开渠道请求维护者提供私密联系方式，不要附问题细节。

Please use **Security → Advisories → Report a vulnerability** when available. If private reporting is unavailable, ask the maintainer for a private channel without disclosing details publicly. There is no guaranteed response time for development builds.

## 所需信息 · What to include

- 系统、架构、版本及提交号或安装包 SHA-256。Include the platform, version and build identifier.
- 在隔离环境中用虚构数据复现的最少步骤、预期行为、实际影响。Use the smallest reproducible example with synthetic data.
- 涉及项目连接时说明授权模式和项目边界。Describe the permission level and expected isolation.

不要发送真实数据库、明文备份、原始日志、聊天记录、客户端配置、API 密钥、签名密钥或令牌。不要测试他人的系统或数据。若凭据已泄漏，请先在相应供应商处轮换，或在 Prism 设置中撤销项目连接。

Never attach real profiles, backups, raw logs, conversations, MCP configurations or credentials. Only test on systems and data you control. Rotate exposed credentials and revoke affected grants promptly.

## 范围 · Scope

重点关注越权读取或写入、外发设置失效、密钥泄漏、备份恢复中的数据损失和来自不可信内容的风险。本地 MCP 授权不能隔离可直接读取数据库文件的进程。查看[隐私说明](docs/PRIVACY.md)与[架构边界](docs/ARCHITECTURE.md#安全模型)。

Report unexpected access, disclosure, data loss or failures of outbound controls. Processes with direct access to your database are inside the local trust boundary. Private notes and JSON backups can contain plaintext.
