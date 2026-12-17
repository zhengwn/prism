# 让两个客户端复用一次打包经验

[English walkthrough](#english-walkthrough) · [工具参数](REFERENCE.md#项目-mcp-工具)

这次练习使用虚构项目 **Atlas**。目标是让第二个客户端说清楚“哪里失败、怎么修、还没验证什么”。只需要本机 Prism 和两个独立的 MCP 连接。示例是工具参数，使用能直接调用工具的客户端时无需模型密钥。若通过聊天让 Agent 操作，请先了解该客户端会把哪些内容发给模型。

## 1. 分别授权

在桌面「设置 → 集成 → 项目连接」创建 Atlas。给客户端 A 创建「新增需审核」连接。再选择同一个项目，为客户端 B 创建「只读」连接。只把各自的配置交给对应客户端。配置含访问令牌，请勿提交到 Git。不要再添加通用连接。

## 2. A 提交一次经验

在 A 调用 `prism_save_experience`，传入下面的 JSON。只提交选定的摘要，避免粘贴完整会话。

```json
{
  "request_id": "atlas-mac-001",
  "task": "Atlas 安装包启动失败",
  "body": "开发机可启动，干净环境缺少运行时。",
  "attempts": "只重建前端没有解决问题。",
  "method": "将运行时打进安装包，再在没有开发工具的机器上检查本地服务。",
  "result": "应用可以离线启动，退出后端口释放。",
  "verification": "macOS ARM64，离线启动和退出",
  "limitations": "Windows 尚未验证。"
}
```

保存返回的 `id` 和 `revision`。网络中断时，用同一请求标识和相同内容重试。待审核记录不能由 B 查询。

## 3. 人审核，B 回查

打开「知识库 → Agent 记录 → 待审核」，刷新后检查作者和验证范围，再点击「允许入库」。此时 B 已可读。只有你核实了结论后才点「确认结论」。

在 B 调用 `prism_get_context`，传入 `{"task":"Atlas 安装包启动失败","limit":3,"max_chars":3000}`。检查返回的记录 ID 是否与 A 的一致。用 `prism_get_knowledge` 传入该 `record_id` 核对原记录。若返回 `citationOnly`，必须回查全文后再引用。

期望的回答是“Atlas 的 macOS 包需要内置运行时。只重建前端无效。Windows 尚未验证。”附记录 ID 和版本。如果只有不相关资料，应说明依据不足。

## 4. 纠正并撤权

在桌面打开「修订与建议」，把验证范围细化为“macOS ARM64，首次安装后离线启动和退出”。保存后，B 按 ID 再查应看到新版本，旧版仍可按修订号读取。确认状态需要重新核对。B 的只读连接不能写入。撤销 B 的授权，下一次调用应失败，已复制到客户端的内容仍可能保留。

## English walkthrough

1. In **Settings → Integrations → Project connections**, create a disposable Atlas project. Give A permission to submit for review. Give B a separate read-only connection to Atlas. Keep each configuration private. No general library connection is needed.
2. Call `prism_save_experience` in A with the sample above. You can translate its values while retaining the field names. Keep the returned ID. Retrying the identical request must return the same record.
3. Before admission, B cannot retrieve the record. In **Knowledge → Agent records → Pending review**, inspect the submission and admit it. Confirm the conclusion only after checking it.
4. Call `prism_get_context` in B with the same task wording. Read the matching record with `prism_get_knowledge` using its ID. Cite the revision. Rebuilding only the UI failed. Bundling the runtime worked on Apple Silicon macOS. Windows remains unverified in this example.
5. Correct the verification scope in the desktop app. B should see the latest revision and can read the previous one by number. Revoke B's connection and check that its next request fails. Revocation cannot erase copies already read by a client.
