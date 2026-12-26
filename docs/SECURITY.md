# 安全报告 · Security policy

Prism 自托管服务版 0.1.0 仅供本地工程验证。已有本机所有者登录，尚无远程授权、完整文档权限和生产部署保障，不要公开部署。优先在当前开发版本复验问题，历史试用包没有持续安全更新承诺。

能写入服务数据目录或执行容器内命令的人具有恢复所有者访问的能力。请限制主机与数据卷访问，勿分享一次性码、Cookie 或数据库副本。若会话泄漏，使用[恢复访问](../README.md#首次登录与恢复访问)重置密码以撤销旧会话。仅生成恢复码不会撤销已有会话。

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

The service preview has no production authentication. Do not expose it publicly. Report unexpected access, data loss or data leaving your control.
