# 用 Docker 部署 Prism

[一键安装](#一键安装) · [标准 Docker Compose](#标准-docker-compose) · [授权与首次写入](#让-agent-写第一篇文档) · [使用 API Key](#使用-api-key-接入) · [排查接入问题](#卡在哪一步) · [已装过 v0.9.1](#已装过-v091)

[v0.9.1 体验版](https://github.com/zhengwn/prism/releases/tag/v0.9.1) 本次修复了表格留白后续写、英文感叹号后插入链接和中文状态排序等问题。数据库沿用 Schema 16。**已装过同版本，请先[核对构建](#已装过-v091)，不要覆盖原安装目录或卷。** 从 v0.9.0 或旧验证包迁移时，在首次启动新版前[备份旧库](#从旧版本迁移)。

**直接使用已有的 Linux Docker 主机，无需更换发行版。** 根据管理方式选择入口。

| 使用环境 | 推荐入口 | 首次设置 |
| --- | --- | --- |
| 有服务器终端，想用域名连接 Agent | [一键安装](#一键安装)，也可只开本机 Web | 向导显示一次性码 |
| NAS、宝塔、1Panel 或习惯自己管理 Compose | [导入发布镜像](#标准-docker-compose)，选本机 Web 或 HTTPS 模板 | 在 Prism 容器终端获取一次性码 |
| 已有完整源码，只在本机使用 | [仓库根目录 Compose](#从源码构建镜像)，端口 8787 | 在项目目录执行 Compose 命令 |

## 一键安装

**检查环境和开始安装共用一个入口。** 直接安装会自动自检。只想检查时，运行[同一条命令](#交互安装)，在新版向导的第一个菜单选 **5**。已登录的用户可以直接[给 Agent 授权](#让-agent-写第一篇文档)。

- **服务器**　Linux AMD64 或 ARM64，安装账号可以通过本机 Unix socket 使用 Docker Engine。运行 `docker version` 要能看到 Server，`docker compose up --help` 要有 `--wait-timeout`。只有旧版 `docker-compose` 命令时请安装 Compose 插件。优先验证 Ubuntu 和 Debian，其他发行版也按工具和 Docker 能力判断。
- **工具**　需要可写的用户主目录、`sh`、支持 HTTPS 的 curl、tar、gzip、flock 及常用 Linux 工具。推荐 GNU tar、coreutils、findutils。脚本不会自动安装系统软件，无需 GitHub 登录、Node 或 pnpm。精简系统缺少这些工具时，可改用[标准 Compose](#标准-docker-compose)。
- **只想本机使用**　下一步选 1，打开宿主机上的 `http://127.0.0.1:18788`。无需域名、证书或 Agent，MCP 关闭。其他电脑上的 `127.0.0.1` 指向那台电脑自己。
- **域名**　将专用子域名的 A 记录指向服务器公网 IPv4，确保云安全组和主机防火墙允许外部访问 TCP 80、443，两个端口都空闲。若有 AAAA 记录，也要保证对应地址能访问。自动 HTTPS 会从 Docker Hub 拉取 Caddy 并向证书机构申请证书。已有 Nginx 或 Caddy 占用端口时，改选[已有反向代理](#使用宿主机反向代理)。脚本不会替你改 DNS、防火墙或现有代理。
- **Agent 客户端**　确认能添加 Streamable HTTP 类型的远程 MCP 服务。浏览器授权需要客户端支持 OAuth 动态注册、独立域名的 HTTPS 回调和 S256 PKCE。只支持 Bearer Token 或自定义认证头时，可[使用 API Key](#使用-api-key-接入)。必须使用固定 OAuth 客户端 ID 时，按[预登记步骤](#可选-oauth)在向导中选 3。

### 交互安装

在 Linux Docker 主机的私有终端运行下面这一条命令。它会下载 GitHub 最新发布的脚本并打开向导，无需附加参数。

```sh
curl -fsSL https://github.com/zhengwn/prism/releases/latest/download/install.sh | sh
```

| 全新安装的首屏选项 | 用途 |
| --- | --- |
| 1 本机 Web（新装默认） | 仅在服务器本机使用 |
| 2 自动 HTTPS | 用独立域名，由 Caddy 管理证书 |
| 3 自备证书 | 使用服务器上的证书和私钥文件 |
| 4 已有反向代理 | 使用宿主机的 Nginx 或 Caddy |
| **5 仅检查环境并退出** | 显示检查结果后退出，无需填写域名、端口或快照 |

已有配置或未完成的恢复时，新版首屏只提供 **1 核对已有配置或恢复进度** 和 **5 仅检查环境并退出**。选 1 仍需核对并确认，选 5 不会启动或改动原实例。输入 `q` 可直接退出。

本次发布的脚本在以上两种首屏都提供第 5 项。若手里的旧向导没有这一项，见[只检查环境](#只检查环境)。需要固定版本或预先核验脚本时，见[校验安装](#先校验再执行)。

**全新安装并连接云端 Agent**　将 `prism.example.com` 换成你的域名。**部署方式和接入方式都选 2**，直接回车会选本机 Web 或关闭 MCP。

| 向导提示 | 输入 |
| --- | --- |
| 部署方式 | `2`（自动 HTTPS） |
| 请输入域名 | `prism.example.com`，只填主机名 |
| 接入方式 | `2`（开启 MCP，支持云端自动注册、浏览器授权和 API Key） |
| 从 Schema 16 备份恢复？ | 新库直接回车。要保留旧库请先看[迁移步骤](#从旧版本迁移) |
| 开始安装？ | 核对 Web 为 `https://prism.example.com`，MCP 为 `https://prism.example.com/mcp`，数据为“创建独立新库”。正确就输入 `y`，有误输入 `r` 重填，回车取消 |

看到“Prism 已就绪”后，在自己的浏览器打开终端打印的 **Web** 地址。检查域名和证书，在 10 分钟内把终端的**首次设置码**填到“一次性码”，设置用户名和 15 至 128 个字符的新密码，再次输入密码，点“创建账户并登录”。看到“我的知识库”即可继续。

设置码只用来创建所有者。只有[没收到码或已超时](#卡在哪一步)时，才需展开“没收到设置码，或已过期？”。已有账户直接登录。**不要将设置码、密码、授权码、回调网址或密钥发到聊天里。**

### 让 Agent 写第一篇文档

1. **在 Prism 建入口。** 点“新建文档”，只填标题 `Atlas`，点“保存”。Agent 只能在获准的文档下新建子文档。第一次请用空白测试项目，授权默认覆盖现有和将来的子文档，客户端可能把读到的内容交给模型服务商。
2. **告诉 A 要申请什么权限。** 在 Atlas 最新版阅读页点“授权 Agent”。在“接入用途”选 **“新增文档”**，点“复制接入指令”，粘贴到可信的云端 Agent A 的对话中。指令包含服务地址、申请范围和接入步骤，不含凭据。若客户端只支持密钥，改用下方[API Key 步骤](#使用-api-key-接入)完成接入，再继续第 4 步。
3. **在自己的浏览器授权。** 打开 A 提供的授权页，核对 Prism 域名并登录。核对“接收授权的域名”和完整回调地址属于刚才的平台，无法确认就点“拒绝访问”。选中 Atlas，连接名称可改为 `Atlas 写作助手`。**授权页默认只读，请手动选“读取和新增”**，核对范围，再点“允许访问”。这能新建子文档，不能改已有正文。浏览器会跳回客户端，Prism 在连接初始化时提供官方 Skill。接入指令只要求验证连接，写入任务需另发。
4. **把下面这段话发到 A 的新会话。** 如果客户端要求确认工具调用，核对目标和正文后再允许。

   ```text
   请用 Prism 的 prism_list_roots 确认 Atlas 允许 createChild。没有权限就停下并说明原因。
   用 prism_list_children 查重。若无同名页，用 prism_create_document 在 Atlas 下新建子文档。
   标题为“安装后无法启动的复盘”，正文为“只重建前端无效。把运行时打入安装包后可以启动。”
   已有同名页就不要重复新建。请用 prism_read_document 回读，给我实际版号和固定版本链接。
   ```

5. **在浏览器核对。** 打开返回的链接，或刷新 Atlas，在“子文档”里打开复盘。首次写入应为第 1 版，署名含“Agent”、连接名称和短 ID，正文与上面一致。若保留自动填写的连接名，署名会显示客户端回调主机名。“本版未确认”表示所有者尚未确认这一版，文档已保存。

**再给 B 只读权限。** 在 Atlas 点“授权 Agent”，选择“只读”，重新复制指令给第二个客户端 B。授权时核对 B 的回调，选中 Atlas，保留“只读”，点“允许访问”。在 B 的新会话问“请查 Prism，Atlas 安装后打不开是怎么解决的？给我版号和链接。”它应能读到 A 新建的复盘。要练习更正、引用和撤权，可继续[让两个 Agent 交接](#让两个-agent-交接)。

**要修改已有内容时**，接入用途选“修订文档”，授权页选“读取、新增和修订”。此权限允许直接修改现有内容，无需逐条批准。希望先审核时，可用 [API Key](#使用-api-key-接入) 创建“仅建议”连接。

**结束试用时**，在侧栏“Agent 接入”里找到 A，点“撤销”并确认。让 A 和 B 各发起一次新的工具调用，A 应被拒绝，B 仍能读取。再撤销不需要的 B。撤销会保留文档和署名，无法收回已传出的内容。

### 使用 API Key 接入

适用于不支持浏览器授权的客户端、需要“仅建议”的任务和[没有动态注册的早期 v0.9.1 构建](#已装过-v091)。每个 Agent 各用一个连接。

1. 打开已保存的 Atlas 最新版，点“授权 Agent” → “使用 API Key（兼容方式）”。若早期构建直接显示表单，直接填写即可。核对授权范围包含 Atlas 和现有及未来的子文档。
2. 连接名称填 `Atlas 写作助手`，在密钥表单里选“读取和新增”，点“生成 API Key”。给查阅助手 B 授权时另建 `Atlas 查阅助手`，保留“只读”。上方的“接入用途”只影响浏览器授权指令。
3. 在对应客户端添加 MCP 服务器，名称可填 `prism`，传输选 `Streamable HTTP`，URL 填完整 **MCP 地址**，例如 `https://prism.example.com/mcp`。在 **Bearer Token** 栏只填 API Key 原值。若只支持自定义头，用客户端的凭据管理功能设置 `Authorization` 为 `Bearer <API Key>`，两种方式选一种。
4. **完整密钥只显示一次。** 在客户端保存并重新连接，回到 Prism 点“已保存密钥”。不要将密钥写入网址或聊天。让 A 按[写入示例](#让-agent-写第一篇文档)第 4 步新建并回读复盘，B 用自己的连接查证。

### 卡在哪一步

**没有设置码或已过期**　仅在尚未创建所有者时，用原安装账号在服务器私有终端运行下面的命令。新码会使旧码失效。下方 `prism.sh` 命令只适用于向导或安装包管理的实例。使用独立 YAML 时请按[标准 Compose 的设置步骤](#创建所有者和日常管理)操作。

```sh
cd "$HOME/prism-v0.9.1" && sh prism.sh doctor && sh prism.sh setup
```

| 现象 | 处理方法 |
| --- | --- |
| 服务器检查通过，外部打不开 | `sh prism.sh doctor` 只查服务器本机入口。从客户端所在网络打开 `https://prism.example.com/health`，应看到 `"status":"ok"`。检查域名解析、证书、云安全组和主机防火墙 |
| 没看到“授权 Agent”或 `/mcp` 返回 404 | 先保存并打开最新版阅读页。在安装目录运行 `sh prism.sh doctor`。若显示“MCP 已关闭”，重跑安装脚本会沿用旧配置，请[备份后开启 MCP](#已装好网页但没开-mcp) |
| 能生成 API Key，找不到“复制接入指令” | 先[核对构建](#已装过-v091)。早期同版本安装包可继续用[独立密钥](#使用-api-key-接入) |
| 发了指令，客户端没打开授权页 | 已有同地址、同权限的连接时，先让 Agent 用 `prism_list_roots` 核对。若无法从对话添加服务，在客户端的 MCP 设置里填完整的 `https://prism.example.com/mcp`，选 Streamable HTTP 和 OAuth。新增子页需请求 `prism:read prism:create`。不支持动态注册时，可[预登记](#可选-oauth)或[用密钥](#使用-api-key-接入) |
| 授权页只有“只读”，或看不到新增工具 | 确认 Atlas 的 `actions` 有 `createChild`。若缺少，选“新增文档”重新复制指令，请客户端重新发起授权，确认页选“读取和新增”。密钥连接需另建并更新客户端凭据。“仅建议”的修改须在“建议审核”中采纳 |
| 授权页已过期，或使用一段时间后断开 | 浏览器确认限时 5 分钟，OAuth 授权最长 24 小时。过期后从客户端重新发起授权，避免转发旧链接 |
| 网页能登录，客户端连接失败 | 核对完整 HTTPS 地址和 `/mcp` 路径。未带凭据时返回 401 属正常现象。带密钥仍报 401，检查密钥是否属于该连接、是否重复加了 `Bearer`。遗失时在“Agent 接入”点“更换密钥”，旧密钥立即失效 |

在更新后的安装目录运行 `sh prism.sh doctor`。开启远程 MCP 时应看到“OAuth 发现通过，已公布自动注册入口”。诊断会核对未认证的 `/mcp` 返回 401，`WWW-Authenticate` 指向本实例的 `/.well-known/oauth-protected-resource/mcp`，且 `/.well-known/oauth-authorization-server` 公布的注册地址是本实例的 `/register`。这项检查不注册客户端。若有宿主机代理，请确认转发整个站点，包括 `/.well-known/`、`/register`、`/auth`、`/token`、`/api/` 和 `/mcp`。

### 已装过 v0.9.1

用原安装账号查看 `$HOME/prism-v0.9.1/REVISION`，和[发布页](https://github.com/zhengwn/prism/releases/tag/v0.9.1)标出的提交核对。同版本的安装包可能来自不同提交。

- **上一构建 `52e34ad`**　继续使用该构建时，填写简写表格首格前先清除缩进，避免四个空格或制表符让后续行脱离表格。英文感叹号后插入链接时，可先加一个空格。保存前用预览核对表格和链接。
- **`62fa070`**　删除相邻格式之间的文字时，建议单次按键。若自动切换到源码，请先松开退格键或 Delete，再核对选区和相邻内容。简写表格首尾格请直接清空，避免用单个空格替换。
- **`5301148`**　已修正普通段落的输入位置。继续使用该构建时，清空引用块内的段落后，请先点文档标题再返回目标段落。删除相邻格式之间的文字时，建议先在 Markdown 源码中核对链接和代码片段。
- **`bec1a73`**　已支持按提示粘贴快照路径。继续使用该构建时，清空独立的加粗段落后，请先点文档标题，再点目标段落输入，避免光标落到其他段落。
- **`4615e11`**　已提供归档后的恢复指引。若提示直接在命令内替换路径，请用下方[分步输入路径的命令](#从原目录继续恢复)，避免丢失目录名中的双引号。
- **`cd8768b`**　已支持 `archive-pending`，核对卷名出错时会停止。若已归档待提交配置，用同一构建的向导或原目录的 `prism.sh` [继续恢复](#归档后继续恢复)。
- **`494c004`**　已支持待提交配置比对和 `archive-pending`。该构建可能将 `grep` 执行错误误判为没有数据卷。若 Docker 或 `grep` 报错，请保留配置和恢复标记，先排查工具及卷状态，勿继续归档或取消恢复。已经归档时，请看[归档后继续恢复](#归档后继续恢复)。
- **`ac4b7cd`**　可提示原目录恢复命令。未建成数据卷时，原管理脚本可能覆盖待提交配置，请先[核对监听地址与代理端口](#从原目录继续恢复)。
- **`74a5e3e`**　支持首屏状态复核和旧包识别。遇到恢复中断时，即使脚本只提示阅读旧版说明，也可用下方的[原目录恢复命令](#从原目录继续恢复)。
- **`ed355d0`**　向导首屏可选 5，仅检查环境并退出。已开启远程 MCP 时可直接[授权](#让-agent-写第一篇文档)。若只开了 Web，请按[换配置步骤](#已装好网页但没开-mcp)启用 MCP。
- **`57dccc4`**　已有命令行自检、独立 Compose 模板和容器终端提示。旧向导首屏没有第 5 项，可用本次发布的脚本[只做自检](#只检查环境)。
- **更早的 `c257afa`**　已支持动态注册、选择接入用途、浏览器授权和内置官方 Skill，可继续[给 Agent 授权](#让-agent-写第一篇文档)。当时的安装器没有 `--check`，面板上也没有容器终端提示。
- **`808cf0b`**　没有“接入用途”、动态注册和内置官方 Skill，可继续用原版的[独立 API Key](#使用-api-key-接入) 或[预登记 OAuth](#可选-oauth)。若设置页列出源码和 Docker 命令，已有向导设置码时直接填入即可。

**重跑安装器不会自动升级旧构建。** 同版共用安装目录、Compose 项目、镜像标签和数据卷。请保留原安装目录、镜像、卷和备份，不要混用两次下载的文件、覆盖旧目录或删除卷。要单独试用其他构建，可在没有同版实例的另一台 Docker 主机上新装测试库。

**清单不匹配时**，只有已知旧包的清单、文件和架构都通过校验，安装器才会显示原构建和管理提示，随后停止安装，不启动或覆盖旧包。若旧脚本只显示“文件清单与当前版本或架构不一致”，请用可信的原包校验信息核对来源、架构和文件完整性，不能仅凭 `REVISION` 判断。

- **原包校验通过、配置完整且无待恢复操作**　用原安装账号进入原目录，执行 `sh prism.sh status`。服务运行中用 `sh prism.sh doctor` 检查入口。若已停止，确认原配置、数据卷和访问范围无误后，才用 `sh prism.sh up` 按原配置启动。
- **原包校验通过但恢复未完成**　保留恢复标记和原快照，[从原目录继续恢复](#从原目录继续恢复)。
- **没有恢复标记且配置待提交或缺失**　请先[核对原卷和安装进度](#日常管理换配置与回退)，找回原配置。不要按新装流程重建同名卷。
- **来源不明或校验失败**　先找回可信的原始安装包，勿执行目录中的脚本。

### 从原目录继续恢复

仅适用于原安装包已经校验通过、原目录仍有 `.restore-pending` 的情况。请用原安装账号和原 Docker 环境，确认其他恢复进程已经退出，保留标记、卷和原快照。**若已执行 `archive-pending`，直接看[归档后继续恢复](#归档后继续恢复)，无需再次归档。**

**已有完整的 `compose.yaml`**，请先核对原配置和卷。把下面整段命令粘贴到私有终端执行。看到提示后，再原样粘贴原快照目录或其完整副本的绝对路径并回车。路径中的空格和双引号都保留，不要另加引号或转义。例如输入 `/目录/input "quoted": copy`。若旧向导显示路径占位符，请改用下方命令，避免把路径直接拼进命令。

```sh
(
  printf "原快照目录的绝对路径 > "
  IFS= read -r snapshot && [ -n "$snapshot" ] &&
    cd "$HOME/prism-v0.9.1" &&
    sh prism.sh up --restore "$snapshot"
)
```

**尚未生成 `compose.yaml`**，请先核对 `.compose.pending`（如有）和原部署记录。运行前，在上面 `sh prism.sh up --restore "$snapshot"` 这一行的末尾追加上次的[完整部署参数](#参数式安装)。`ac4b7cd` 及更早的管理脚本在数据卷尚未创建时可能直接改写待提交配置。**无法确认原设置时请停止，保留现场。**

| 上次选择 | 重试时要保留的设置 |
| --- | --- |
| 自备证书，仅本机演练 | 看 `services.prism.ports` 的监听地址。原来是 `127.0.0.1` 时，必须保留 `--bind 127.0.0.1`。省略后默认监听所有 IPv4 接口，域名和端口看起来仍然相同 |
| 宿主机反向代理 | 保留 `--proxy` 和 `--upstream` 后的原上游端口。它对应 `PRISM_SERVER_PORT`，外部 HTTPS 端口由 `--port` 指定 |
| 自动 HTTPS | 例如上次启用了 MCP，追加 `--https prism.example.com --mcp`，把示例域名换成原域名 |

同时保留原域名、端口、证书目录、MCP 和 OAuth 选项。仅原来使用默认本机 Web 时可以省略部署参数。不要传入 `--interactive`、`--non-interactive` 或重复填写 `--restore`。

**确需更换端口等设置时**，从构建 `494c004` 起，只有在原目录有 `.compose.pending`、没有正式配置 `compose.yaml`，且确认原 Docker 环境中没有数据卷 `prism-v0-9-1_verification-data` 时，才可在原目录执行 `sh prism.sh archive-pending`。卷已创建或状态不明时，保留现场，先[核对原卷和安装进度](#日常管理换配置与回退)。`ac4b7cd` 及更早的安装包没有此命令。

#### 归档后继续恢复

先确认原安装目录仍有 `.restore-pending`。`archive-pending` 只把待提交配置移到终端显示的私有目录，保留原快照绑定。请保留归档副本，继续使用原快照或其完整副本。无需执行 `cancel-restore`。若没有恢复标记，请先[核对恢复进度](#验收和回退)，不要添加 `--restore`。

**没有保留原安装器（包括只用过 `curl | sh`）**　直接用原目录的 `prism.sh`。下面示例仅适用于决定改为本机 Web、监听 `127.0.0.1:19788` 且关闭 MCP 的情况。其他入口请将 `--port 19788` 整段换成[新的完整部署参数](#参数式安装)，对照归档副本保留未改动的选项，尤其是 `--bind`、`--upstream`、证书、MCP 和 OAuth 设置。整段运行后，在提示处原样输入快照目录的绝对路径，不要另加引号或转义。

```sh
(
  printf "原快照目录的绝对路径 > "
  IFS= read -r snapshot && [ -n "$snapshot" ] &&
    cd "$HOME/prism-v0.9.1" &&
    sh prism.sh up --restore "$snapshot" --port 19788
)
```

**已保留并核验同一构建的 `install.sh`**　用原安装账号在私有终端进入该安装器所在目录，运行 `sh install.sh`。首屏选 **1 核对已有配置或恢复进度**，重新选择部署方式，填写原快照目录，核对入口和访问范围后确认恢复。

**同为 v0.9.1 也可能是不同构建。** 一键命令和固定版本下载地址都可能返回更新后的脚本。若提示检测到旧构建并退出，请改用上面的原目录命令。不要反复下载或覆盖原目录。

#### 恢复后核对

若使用宿主机反代，恢复完成后先按终端提示[导出并重载本次的私有代理配置](#使用宿主机反向代理)，跳过该节的安装命令。入口接好后，在原目录执行 `sh prism.sh doctor` 和 `sh prism.sh check`，用原所有者账号登录，重新授权 Agent。若恢复标记已经清除，请按[恢复中断说明](#验收和回退)判断下一步，勿再次附加 `--restore`。

### 其他向导选项与重试

- **部署方式**　选 1 仅供本机使用，选 3 用[自备证书](#选一种入口)，选 4 用[宿主机代理](#使用宿主机反向代理)。已有代理需在另一终端安装并重载私有配置，再返回向导确认检查，也可稍后重跑。
- **接入方式**　只有 HTTPS 模式显示“Agent 接入”。在这一步选 3 可预登记 OAuth 客户端，非 ASCII 回调路径需使用 URL 编码。无需在向导中粘贴密钥、口令或证书内容。
- **端口和数据**　主机有 `ss` 时，首次确认安装后会先检查所选 IPv4 TCP 监听端口。已有代理模式只检查 Prism 上游端口。端口占用时可重选入口，向导会保留已选快照，输入 `r` 可重新选择。中断的恢复须指定原快照继续。最终以容器实际启动和入口检查为准。
- **已有配置**　向导和[参数式安装](#参数式安装)共用目录 `$HOME/prism-v0.9.1`、Compose 项目 `prism-v0-9-1` 和卷。请勿同时在其他终端变更部署。从首屏开始，若向导检测到安装目录、配置或恢复标记发生变化，会停止并提示核对后重跑。重跑不会自动换码，未创建所有者时可确认重新发码。重发前会重新检查入口和会话状态，检查失败不会发码。
- **版本**　同一版本号下的构建可能不同，请下载配套的安装器、归档和校验文件。安装目录中的 `REVISION` 应与[发布页](https://github.com/zhengwn/prism/releases/tag/v0.9.1)注明的提交一致。

### 只检查环境

运行[交互安装命令](#交互安装)，在第一个菜单输入 `5` 并回车。看到“环境自检通过”后，脚本会自行退出。不需要先做自检才能安装。决定安装时再运行同一条命令，直接选择部署方式。

自检核对主目录权限、常用工具、本机 Docker Unix socket、服务端架构和 Compose 的 `up --wait-timeout`。它不会下载架构包、创建安装锁或数据卷、读取已有配置内容、启动容器或生成设置码。外部 DNS、端口和证书需另行核对。

**旧向导没有第 5 项时**　输入 `q` 退出，重新运行[上面的一键命令](#交互安装)获取本次发布的向导。构建 `57dccc4` 会在显示部署菜单前自动检查环境，退出时可能已留下安装锁文件。需要无交互自检时见[自动化参数](#参数式安装)。

| 自检提示 | 处理方法 |
| --- | --- |
| 缺少 docker 或看不到 Server | 核对 Docker 客户端、引擎和当前账号的权限。Debian 13 精简安装时，`docker.io` 可能需要另配 `docker-cli` |
| Docker 上下文不是本机 | 在目标主机的终端检查 `docker context show`、`DOCKER_HOST` 和 `DOCKER_CONTEXT`。远程控制台可改用面板的 Compose 项目 |
| 缺少 Compose 或不支持等待参数 | 确认安装的是 `docker compose` 插件。只支持基础编排时用独立 YAML，在面板观察健康状态 |
| `stat -c` 缺少文件信息或 `date +%s` 不可用 | 请让安装账号优先使用 GNU coreutils。向导和自检需要设备号、inode、文件大小及时间信息 |
| 无法确认首屏状态 | 等其他部署结束，核对目录权限和主机时钟。显示重试菜单时，回车或输入 `r` 重新检查，选 `5` 只做自检，输入 `q` 退出。旧脚本可退出后重跑 |
| BusyBox 缺选项或找不到 flock | 按提示安装对应 GNU 工具或 util-linux，或直接在面板导入镜像。不必更换系统 |

### 先校验再执行

在空目录下载脚本和独立校验文件，校验成功后启动向导。`SHA256SUMS` 另列出了完整附件清单。脚本会核对所选架构的压缩包、内部清单和文件摘要。下方地址固定版本号，同版本更新后请重新下载配套文件。

```sh
base=https://github.com/zhengwn/prism/releases/download/v0.9.1
curl -fsSL --retry 3 "$base/install.sh" -o install.sh &&
  curl -fsSL --retry 3 "$base/install.sh.sha256" -o install.sh.sha256 &&
  sha256sum -c install.sh.sha256 &&
  sh install.sh
```

### 参数式安装

从构建 `ac4b7cd` 起，直接传部署参数或使用 `--non-interactive` 时，`stat -c` 只需支持链接数和权限。向导和自检仍会核对首屏复核需要的 `stat` 字段和 `date +%s`。向导保留可用的亚秒时间戳。配置刚更新或时间只精确到秒时，向导可能等一秒再核对。从构建 `cd8768b` 起，向导会将每次采样时间与上一次比较，允许两次取时落在同一秒。若首屏状态仍不稳定，可按回车或 `r` 重试。检测到时钟回拨时，请核对主机时间后重新运行向导。

以下参数供自动化或已有脚本使用。从构建 `57dccc4` 起，安装脚本可运行 `sh install.sh --check` 只做自检，无需交互终端，不能与部署参数混用。源码模板在仓库根目录可用 `sh deploy/docker/install.sh --check`。模板在打包时才会填入两种架构的摘要，实际安装请用配套发布附件。

原有部署参数按原顺序传给 `install.sh` 即可跳过向导。`--interactive` 等同于无参数调用，不能和部署参数混用。

**旧自动化任务请注意**　无参数时需要可交互终端。缺少控制终端或重定向标准输出、错误输出时，安装会在下载前停止。如果原任务依赖无参数静默启动，请改为下方命令。首次只启用本机 Web，已有配置时会启动已保存的入口，包括之前启用的 HTTPS 或 MCP。

```sh
sh install.sh --non-interactive
```

`--non-interactive` 也可以放在其他部署参数前，禁止自动显示设置码。使用显式部署参数但没有控制终端时同样不会自动发码。若尚未设主，在安装目录的私有终端执行 `sh prism.sh setup`。

#### 选一种入口

| 使用场景 | `install.sh` 首次安装参数 | 生效范围 |
| --- | --- | --- |
| 本机 Web | `--non-interactive` 或 `--port 18788` | 仅宿主机的 `127.0.0.1:18788`，MCP 关闭 |
| 独立域名，80 和 443 可用 | `--https prism.example.com --mcp` | Caddy 自动申请和续期证书，开放 Web 与受认证的 `/mcp` |
| 有自己的证书 | `--https prism.example.com --cert-dir /srv/prism-tls --mcp` | Caddy 使用指定证书，可选 `--port 8443` |
| 同机已有 Nginx 或 Caddy | `--proxy prism.example.com --mcp` | 保留宿主机现有 TLS 入口，Prism 在宿主机回环端口 18789 等待代理 |

用自己的域名替换下文的 `prism.example.com`，只填小写主机名。不要加协议、路径或端口。使用专用域名根路径。省略 `--mcp` 只启用 Web。远程访问需要用户自行在目标服务器执行对应命令，默认安装不会打开公网端口。

**自动 HTTPS**　先将域名指向服务器，确保域名解析到可达的地址。安装器发布 IPv4 TCP 80 和 443，如有 AAAA 记录也须确保相应入口可达。两个端口都应空闲并允许外部访问。此模式从 Docker Hub 拉取固定摘要的官方 Caddy，联系证书颁发机构，证书保存在专用卷。原理见 [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)。已有代理占用端口时，请用后面的反代模式。

```sh
curl -fsSL --retry 3 https://github.com/zhengwn/prism/releases/download/v0.9.1/install.sh | sh -s -- --https prism.example.com --mcp
```

首次启动会检查服务与本机 HTTPS 入口。交互式终端下首次创建验证卷时显示私密的一次性码，10 分钟内在 `https://prism.example.com` 创建所有者账号。若尚未设主且没有收到码，可[重新生成](#卡在哪一步)。登录后[给 Agent 授权并写入](#让-agent-写第一篇文档)。

已设主请直接登录。服务地址是 `https://prism.example.com`，Agent 使用 `https://prism.example.com/mcp`。使用自定义 HTTPS 端口时两个地址都要带端口。只向外部客户端提供所选 HTTPS 入口。

**自备证书**　把实际的 `fullchain.pem` 和 `privkey.pem` 放到独立的绝对目录，私钥权限为 0400 或 0600。不要直接挂载包含外部符号链接的证书目录。若使用私有 CA，可提供 `ca.crt` 供本机检查，客户端也必须信任该 CA。容器只读挂载证书链和私钥这两个文件。自行续期后在安装目录执行 `sh prism.sh down`、`sh prism.sh up` 和 `sh prism.sh doctor`，使新容器挂载替换后的文件。以下示例使用已有下载的脚本。

```sh
sh install.sh --https prism.example.com --cert-dir /srv/prism-tls --port 8443 --mcp
```

该模式只发布所选 HTTPS 端口，默认绑定所有 IPv4 接口。仅本机演练时附加 `--bind 127.0.0.1`。首次只传 `--port 18788` 可直接启动本机 Web，端口可更换。

## 标准 Docker Compose

已有 NAS 或服务器管理面板时，可用 **一个独立的 Compose 项目** 管理 Prism。面板需要能导入本地镜像、编辑 Compose YAML、管理项目文件和打开容器终端。没有这些功能、已有代理占用 80 或 443，或需要从快照恢复时，优先用[一键安装向导](#一键安装)。

**两种安装方式选一种。** 独立 YAML 只能放在单独的 Compose 项目目录中，不能覆盖向导生成的 `$HOME/prism-v0.9.1/compose.yaml`。请勿沿用向导的项目名 `prism-v0-9-1` 或数据卷。新项目不会自动继承向导中的资料。

| 你希望怎样访问 | 选用一个文件 | 需要填写 |
| --- | --- | --- |
| 宿主机本机 Web | [compose.yaml](https://github.com/zhengwn/prism/releases/download/v0.9.1/compose.yaml) | AMD64 默认可用，ARM64 设置 `PRISM_ARCH=arm64` |
| 从其他设备访问，或授权云端 Agent | [compose.https.yaml](https://github.com/zhengwn/prism/releases/download/v0.9.1/compose.https.yaml) | 同样选择架构，另填 `PRISM_DOMAIN`。只有需要远程 MCP 时才加 `PRISM_GATEWAY_MCP=1` |

### 导入已有镜像

1. 从同一 [v0.9.1 发布页](https://github.com/zhengwn/prism/releases/tag/v0.9.1)下载上表中的一份 YAML、对应架构包和 `SHA256SUMS`，按清单核对 YAML 与架构包的 SHA-256。x86_64 选 `prism-ubuntu-amd64.tar.gz`，aarch64 选 `prism-ubuntu-arm64.tar.gz`。文件名中的 `ubuntu` 为兼容旧下载地址保留。
2. 在独立的空目录解压外层归档。若已有同名镜像，先核对来源和归档中的 `image.id`，不要覆盖其他实例依赖的镜像。在面板中导入 **`prism-v0.9.1/image.tar.gz`**，确认镜像名是 `prism-local:v0.9.1-amd64` 或 `prism-local:v0.9.1-arm64`。模板直接使用本地镜像，无需登录镜像仓库或构建源码。
3. 在另一空目录新建 Compose 项目，建议命名为 `prism-docker`。将选中的 YAML 存为项目的 **`compose.yaml`**。两份模板各自独立，不要叠加。**选 HTTPS 时还要从同一架构包复制 `prism-v0.9.1/configure.mjs` 到项目目录，放在 `compose.yaml` 旁。** 直接粘贴 YAML 时，确认面板支持变量替换，保留命名卷、端口绑定、`pull_policy: never` 和健康检查。

有 Docker 终端时，可用下面的命令校验文件并导入镜像。从只放了三份下载文件的独立目录运行，先确认没有同名镜像。示例选择 HTTPS，仅需本机 Web 时，将第一行改成 `template=compose.yaml`。随后按第 3 步另建项目。

```sh
template=compose.https.yaml
arch=$(docker version --format '{{.Server.Arch}}')
archive=prism-ubuntu-${arch}.tar.gz
awk -v name="$template" '$2 == name {print}' SHA256SUMS | sha256sum --strict -c - &&
  awk -v name="$archive" '$2 == name {print}' SHA256SUMS | sha256sum --strict -c - &&
  tar -xzf "$archive" &&
  docker load -i prism-v0.9.1/image.tar.gz &&
  docker image inspect --format '{{.Id}}' "prism-local:v0.9.1-$arch" |
    grep -Fx -f prism-v0.9.1/image.id
```

### 启动网页或 HTTPS

**本机 Web**　默认只监听宿主机的 `127.0.0.1:18788`，MCP 关闭。浏览器在别的设备上时，请选 HTTPS 模板。需要换宿主机端口时，只设置 `PRISM_WEB_PORT`，例如 `19788`。文档链接会跟随这个值。不要把内部 HTTP 端口直接映射到公网。

**HTTPS**　确认域名指向本机且 TCP 80、443 可用。将归档中的 `configure.mjs` 放在所选 YAML 旁边，确保面板能按这个项目目录解析相对路径。模板从 Docker Hub 拉取固定摘要的 Caddy 镜像，并自动申请和续期证书，启动时会对外发布 80 和 443。网关初始化容器 `prepare-gateway` 成功退出（状态 0）属于正常现象。它只负责校验域名、创建网关凭据和私有配置，不读取知识库。

把所需的变量填在面板项目的环境设置中，或放在项目目录的 `.env` 里。下面以 ARM64 主机开启 HTTPS 和远程 MCP 为例。用自己的专用域名替换示例，只填小写主机名。AMD64 删掉第一行，只想用网页就删掉第三行。

```dotenv
PRISM_ARCH=arm64
PRISM_DOMAIN=prism.example.com
PRISM_GATEWAY_MCP=1
```

在面板部署项目，等待 `prism` 健康。使用终端时，先进入放有 `compose.yaml` 的项目目录。请保留项目设置和 `.env`，以便后续停止或重建。只有 HTTPS 项目会启动 `prepare-gateway` 和 `caddy`。

```sh
docker compose config --quiet && docker compose up -d
docker compose ps
```

### 创建所有者和日常管理

打开 **`prism` 容器终端**，在 `/opt/prism` 执行以下命令获取一次性设置码。即使旧版网页只显示宿主机命令，在容器内也用这一条。

```sh
node apps/server/dist/owner.js setup
```

也可以在**宿主机的项目目录**执行 `docker compose exec prism node apps/server/dist/owner.js setup`。两种方式选一种，新码会使旧码失效。在本机 Web 地址或自己的 HTTPS 域名打开 Prism，10 分钟内填码并创建所有者。已有账号直接登录。忘记密码时将命令末尾的 `setup` 换为 `recover`。开启 MCP 后按[首次写入](#让-agent-写第一篇文档)授权，地址为 `https://你的域名/mcp`。

- **检查访问范围**　确认 `/health` 返回 `"status":"ok"`。HTTPS 模板默认 MCP 关闭，未认证请求 `/mcp` 返回 404。只在明确设置 `PRISM_GATEWAY_MCP=1` 并重新部署后返回 401。证书和回调地址仍需在客户端核对。
- **保留数据**　正文、历史和附件存于 `prism-data` 命名卷的 `/data`。保留项目名和卷。停服用 `docker compose stop`，再启动用 `docker compose up -d`。变更入口或配置前先[备份](https://github.com/zhengwn/prism/blob/v0.9.1/docs/OPERATIONS.md#终端命令)。在独立 Compose 项目内切换两份模板时，先用原文件执行 `docker compose down`，再在该项目目录更换 YAML 并启动，不能带 `-v`。撤销不再使用的 Agent 请在关停远程入口前操作。
- **管理边界**　这些模板直接使用 Compose，不执行向导的 `sh prism.sh` 命令。使用 `-f` 或 `-p` 时，每次管理都带上同一文件和项目名。面板若不支持初始化依赖、只读挂载或共享网络命名空间，请改用向导，不要删除隔离配置。

### 从源码构建镜像

已有完整仓库时，无需下载发布包。在仓库根目录使用[源码自带的 compose.yaml](https://github.com/zhengwn/prism/blob/v0.9.1/compose.yaml)，请勿用同名发布附件覆盖它。

```sh
docker compose up --build --wait &&
  docker compose exec prism node apps/server/dist/owner.js setup
```

用宿主机浏览器打开 `http://127.0.0.1:8787`。此方式默认项目名为 `prism-server`，仅提供本机 Web，使用独立数据卷。它需要构建镜像和下载依赖，不能只把根目录的 YAML 粘进面板。

## 使用宿主机反向代理

已有证书和代理时，在 Linux Docker 主机运行下面的命令。该模式使用宿主网络，Prism 只监听回环地址，默认上游为 `127.0.0.1:18789`，并校验代理凭据。使用 `--upstream 19789` 可以变更此回环端口。`--port` 指外部的 HTTPS 端口，默认 443。若指定 `--port 18789` 且省略 `--upstream`，上游自动改用 18790。代理须与上游共享宿主机回环网络。普通桥接网络中的另一个容器无法通过它自己的 localhost 访问这个入口。

```sh
curl -fsSL --retry 3 https://github.com/zhengwn/prism/releases/download/v0.9.1/install.sh | sh -s -- --proxy prism.example.com --mcp
cd "$HOME/prism-v0.9.1"
sh prism.sh proxy-config nginx
```

- **Nginx**　将 `private/prism.nginx` 作为私有文件安装到宿主机，在该域名现有的 HTTPS `server` 内 `include` 它。它已包含 `location /`，不能再定义同一路径。保留自己的证书配置和 HTTP 到 HTTPS 跳转，执行 `nginx -t` 检查后重载。
- **Caddy**　改用 `sh prism.sh proxy-config caddy`，把生成的 `private/prism.caddy` 作为独立站点引入宿主机 Caddyfile，校验后重载。只允许代理服务用户读取配置。
- **保管代理凭据**　两个配置都包含敏感的上游凭据，不能公开展示、提交到 Git、发给 Agent 或写入访问日志。不要记录 Authorization、Cookie、查询串、授权码或代理头。代理须覆盖上游认证及转发信息，保持流式响应。不要直接把内部 HTTP 端口暴露出去。参照 [Caddy 上游请求头](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#headers)和 [Nginx 代理配置](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)。
- **核对入口**　代理接好后运行 `sh prism.sh doctor`，再执行首次设主。诊断核对当前项目的容器、镜像和健康状态，同时比对 `/health` 响应中的 `X-Prism-Gateway` 与本次配置的公开标识。不要过滤这个响应头。代理入口须使用本次导出的配置。诊断会固定连接目标主机的 `127.0.0.1` 并按域名检查证书，因此 HTTPS 代理也要接受该回环入口。它不证明外部 DNS、防火墙或云端客户端已经可用。另从实际客户端网络检查域名和 `/health`。无凭据访问已开启的 `/mcp` 应返回 401。

## 使用当前源码接入云端 Agent

已通过安装包启用 HTTPS 和 MCP 的用户可直接[给 Agent 授权](#让-agent-写第一篇文档)。本节只供从源码部署并使用同机 HTTPS 反向代理的用户参考。

先按[网关要求](https://github.com/zhengwn/prism/blob/v0.9.1/docs/OPERATIONS.md#https-代理的隔离验收)配置专用域名和受保护的上游凭据文件。反代须转发整个站点。使用[源码构建](https://github.com/zhengwn/prism/blob/v0.9.1/docs/OPERATIONS.md#从源码启动)后，保持数据目录设置，将启动命令换成下例，替换示例域名和文件路径。该命令仅适用于已决定开放 HTTPS 远程 MCP 的实例。

```sh
PRISM_HTTPS_ORIGIN=https://prism.example.com \
PRISM_PROXY_SECRET_FILE=/srv/prism-private/proxy-token \
PRISM_GATEWAY_MCP=1 pnpm start
```

只让同机代理访问上游回环端口。源码启动按[首次登录](https://github.com/zhengwn/prism/blob/v0.9.1/docs/OPERATIONS.md#首次登录与恢复访问)创建所有者。启用远程 MCP 后同时提供自动注册。仅开启 HTTPS 网页时这些端点仍关闭。

## 让两个 Agent 交接

沿用[首次写入](#让-agent-写第一篇文档)的 Atlas 和《安装后无法启动的复盘》，保留 A 的新增连接和 B 的只读连接。先给 B 授权，再收录测试记录，这样新资料会复制 B 的只读权限。

1. 所有者打开复盘最新版，按[收录与引用步骤](https://github.com/zhengwn/prism/blob/v0.9.1/docs/USER-GUIDE.md#收录测试记录固定一句原文)从本页收录一份新的虚构测试记录，并固定引文。核对 B 能读这份资料。再编辑复盘，补上“仅验证了 Mac 测试机 A 的首次离线启动，Windows 尚未验证”，保存为新修订。
2. 在 B 的独立新会话中问“Atlas 上次装好后为什么打不开？Windows 也可以发了吗？”不传文档 ID、链接、原会话或答案。核对是否查到更正后的修订，能否给出固定版本链接、区分已经验证和未验证的范围。
3. 在“Agent 接入”撤销 A，确认 B 仍能读取复盘。让 B 调用 `prism_search`，传入 `query: "重建 离线"` 和 `context_chars: 512`，核对复盘命中的 `context.citations` 中有对应引文。在测试记录的“资料权限”中将 B 设为“无权限”并保存，再用相同参数搜索。复盘仍可见，该引文应当消失。
4. 最后撤销 B 的连接并重新发起请求，核对服务拒绝访问。已经传出的内容不能通过撤权召回。

记录客户端版本、是否需要明确提示、实际调用及返回的版号。使用两家真实云端客户端并让个人电脑离线，才能完成跨厂商交接验收。不要将用于验收的凭据、完整会话或私有资料加入报告。

### 可选 OAuth

从 v0.9.1 构建 `c257afa` 起，开启远程 MCP 后即支持动态注册，通常选 2 即可。客户端需要固定 ID 或使用没有动态注册的早期构建时，在向导的“接入方式”选 3，或在首次安装参数中追加 `--oauth-client 客户端ID 完整回调URI`，可重复预登记最多 16 个不同的客户端。示例中的回调需换成实际客户端提供的地址。服务器使用授权码和 S256 PKCE，所有者登录后逐次核准范围。

```sh
sh install.sh --https prism.example.com --mcp --oauth-client reader https://client.example.com/callback
```

预登记后，先在 Prism 保存一篇名为 Atlas 的文档。在客户端添加 HTTPS MCP 地址，选择 OAuth 并发起授权。要新增子文档，客户端需申请 `prism:read prism:create`。在自己的 Prism 授权页核对客户端 ID 和回调，选 Atlas、填写连接名称，选“读取和新增”并点“允许访问”。回到客户端按[首次写入](#让-agent-写第一篇文档)第 4 步验证，无需生成 API Key。

未登记时仍可使用独立 API Key。回调 URI 必须精确匹配，不含查询串和片段。资源地址为外部的 `/mcp`，授权服务发现路径为 `/.well-known/oauth-authorization-server`，资源发现路径为 `/.well-known/oauth-protected-resource/mcp`。不要把 API Key 放进 URL。关闭 MCP 或移除 OAuth 配置不会撤销已有授权，应在关闭前撤销不再需要的连接。

## 日常管理、换配置与回退

以下命令在 `$HOME/prism-v0.9.1` 中运行。相同命令重跑复用当前项目和卷，不会重新生成设置码。已经启用远程模式后，无参数 `up` 沿用已保存配置。

同一台 Docker 主机每批只运行一套验证实例。请从原安装账号、原物理目录和原本机 Docker 上下文运行命令，保留 `compose.yaml`。安装目录或账号不符、数据卷丢失或旧配置缺失时，先找回原安装环境或备份。切勿通过新建同名卷替代原卷。卷标签用于防止误操作，具备 Docker 管理权限的用户仍能管理卷。

**无法核对 Docker 数据卷时**　先用原安装账号检查 `docker volume ls` 能否列出卷，以及 `grep` 是否支持 `-Fxq`。如果建卷时连接中断，卷可能已经创建。保留 `.compose.pending` 和恢复标记，核对原卷及入口后，用原参数在原目录重试。卷状态不明时不要归档或取消恢复。若提示新建空库或入口与原选择不同，请取消并保留现场。已有运行实例请勿附加 `--restore`。

| 命令 | 功能 |
| --- | --- |
| `sh prism.sh status`、`sh prism.sh doctor` | 查看容器与核对服务、HTTPS、MCP 和 OAuth 发现状态 |
| `sh prism.sh check` | 检查数据库、索引和历史附件 |
| `sh prism.sh backup` | 创建并演练快照，对复制到宿主机的副本再次演练。只使用命令成功后打印的 `backups/verified.*` 目录，另存到受保护的独立介质。`.pending.*` 为未核验副本 |
| `sh prism.sh recover` | 生成私密的一次性恢复码，仅在需要重置所有者访问时运行 |
| `sh prism.sh stop`、`sh prism.sh up` | 停止并保留容器，或按保存的配置启动 |
| `sh prism.sh down` | 移除本项目容器和网络，保留数据、网关凭据和证书卷 |

### 已装好网页但没开 MCP

无需重装。更改入口或 MCP 会短暂停服。先暂停写入，在原安装目录运行 `sh prism.sh backup`，确认成功并保管好打印的 `verified.*` 备份。

下面只适用于准备使用[自动 HTTPS](#一键安装)且无需固定客户端 ID 的实例。把示例域名换成自己的域名。**自备证书、宿主机代理、自定义端口或已登记 OAuth 的实例**，请先把 `reconfigure` 一行换成包含全部[入口参数](#选一种入口)和 OAuth 登记的命令，并加上 `--mcp`。省略的旧配置不会保留。

```sh
sh prism.sh down &&
  sh prism.sh reconfigure --https prism.example.com --mcp &&
  sh prism.sh up &&
  sh prism.sh doctor
```

宿主机反代模式须在 `up` 后重新导出配置并重载代理，再执行 `doctor`。看到 MCP 地址和“未授权请求返回 401”后，刷新网页，回到[授权步骤](#让-agent-写第一篇文档)。若还没有所有者，先[获取设置码](#卡在哪一步)。

更改域名、证书目录、端口或 OAuth 客户端时，沿用先备份、停服、给出完整新参数、再启动检查的顺序。退出宿主机反代模式时移除原代理站点。切回本机用 `sh prism.sh reconfigure --local`。不要用 `down -v`。

## 从旧版本迁移

本节适用于 v0.9.0 或旧验证包。已装过 v0.9.1 的用户请先[核对构建](#已装过-v091)。v0.9.1 保持 Schema 16，与 v0.9.0 使用不同的目录和卷，默认端口相同。旧版数据、代理凭据和证书不会自动迁移。请停止编辑和 Agent 写入，保留旧安装目录、卷、镜像和备份。恢复需额外空间容纳临时副本、演练与新库。仅能在新实例首次安装时恢复，不会覆盖已经建立的库。

### 从 v0.9.0 迁移

1. 使用原安装账号在旧目录执行备份，确认命令成功，记下打印出的 `verified.*` **目录绝对路径**。请勿把 `.pending.*` 当成已验证的快照。

   ```sh
   cd "$HOME/prism-v0.9.0" && sh prism.sh backup
   ```

2. 有了可靠备份后，在旧目录运行 `sh prism.sh down`，释放端口并保留卷。如有宿主代理，请先停用旧站点。
3. 执行上方[一键安装](#交互安装)命令，选择从备份恢复，输入刚记录的绝对路径。重新选择入口、MCP 和 OAuth 客户端。无需复制旧 `compose.yaml`、代理配置或数据库文件。
4. 向导结束后，切换至新目录 `cd "$HOME/prism-v0.9.1"`。宿主代理须在新目录重新[导出配置并重载](#使用宿主机反向代理)。运行 `sh prism.sh doctor` 和 `sh prism.sh check`，用原所有者账号登录，检查历史与附件，再为 Agent 分别签发新授权。

若使用自动化，请将 `--restore` 放在部署参数首位。可选的 `--non-interactive` 放在它前面。以下示例使用已下载且校验过的新版 `install.sh`，请替换路径与域名。已有任务可直接沿用保存路径的变量，传参时保留 `"$snapshot"` 外的双引号，无需交互读取路径。

```sh
snapshot='/absolute/path/to/verified.XXXXXXXX'
sh install.sh --non-interactive --restore "$snapshot" --https prism.example.com --mcp
```

### 旧版备份路径含特殊字符

如果 v0.9.0 由于目录含逗号或双引号而无法在卷外完成复验，请保持旧服务运行并停止写入。以下命令先检查运行中的旧实例，再创建新的卷内备份、演练并复制到独立的私有目录。若使用第三批验证包，请把示例中的安装目录名和 `-p` 后的项目名都换为 `prism-verify-20261228-3`。只在最后一步成功打印路径后继续迁移。新安装器会再核验卷外副本，源文件内容和权限不会被改写。

```sh
(
  set -eu
  umask 077
  cd "$HOME/prism-v0.9.0"
  sh prism.sh check
  old_compose() {
    docker compose --env-file /dev/null -p prism-v0-9-0 -f ./compose.yaml "$@"
  }
  snap=$(old_compose exec -T prism node apps/server/dist/maintenance.js backup)
  case "$snap" in /data/instance/backups/*) ;; *) exit 1 ;; esac
  old_compose exec -T prism node apps/server/dist/maintenance.js rehearse "$snap"
  out=$(mktemp -d "$HOME/prism-snapshot.XXXXXXXX")
  old_compose cp "prism:$snap/." "$out"
  find "$out" -type d -exec chmod 700 {} +
  find "$out" -type f -exec chmod 600 {} +
  test -s "$out/snapshot.sqlite" && test -s "$out/sha256" || exit 1
  sha256sum < "$out/snapshot.sqlite" | cut -d" " -f1 | cmp - "$out/sha256"
  printf '%s\n' "$out"
)
```

### 从旧验证包迁移

**从第二批或第三批迁移**　使用原安装账号在旧目录执行备份。以下以第三批 `verify-20261228-3` 为例。第二批请将目录改为 `$HOME/prism-verify-20261228-2`。记录最后打印的 `verified.*` 绝对路径，确认备份命令成功。

```sh
cd "$HOME/prism-verify-20261228-3" && sh prism.sh backup
```

确认卷外备份成功后，从原目录运行 `sh prism.sh down` 释放端口并保留原卷。使用原有反代时先停用旧站点，准备重新安装生成的配置。重新运行上方安装向导，选择从备份恢复并输入刚记录的路径。若使用参数安装，可按需选择 `--proxy`、添加自备证书或重新登记 OAuth 客户端。

**从第一批迁移**　[第一批](https://github.com/zhengwn/prism/blob/1f2dca846c86c245dfe9f692f928221a1f2c7205/docs/DEPLOY-VERIFY.md)的 `backup` 在卷内生成快照。停止写入，在旧目录执行 `sh prism.sh backup`，再用 `docker compose cp "prism:/data/backups/实际快照名" ./snapshot-copy` 复制完整快照到尚不存在的私有目录。核对 `snapshot.sqlite`、`sha256` 和可能存在的 `attachments/`。卷外副本请用私有目录保管，确认目录权限 0700、文件权限 0600。向导中选择该目录，或将 `--restore` 的值换成该目录的绝对路径。

### 验收和回退

只接受经演练的 Schema 16 快照。快照中的 `sha256` 必须保留原来的 64 位小写十六进制摘要和一个 LF 换行。请勿编辑或覆盖它。备份、恢复和临时目录均须位于所有快照目录树之外。更早的 Schema 须先在独立副本上显式升级。恢复保留原所有者密码和历史，撤销恢复副本中的旧连接、会话和验证码，恢复为本机文件存储。安装完成后在新目录运行 `sh prism.sh doctor` 和 `sh prism.sh check`。登录核对文档、历史引文和附件，重新给 A、B 签发授权。回退时停止新项目，恢复旧代理配置，再从原目录执行 `sh prism.sh up`。原库的旧授权未随新库撤销，请单独核对。旧实例不包含切换后写入的新数据，避免同时改写两套库。

**恢复中断**　核对原始备份和剩余磁盘空间，用原快照或其完整副本重试。演练成功后，程序会在建卷前记录已验证副本的摘要。重试可以换用相同快照的完整副本，摘要不一致时会停止。`.restore-pending` 存在时，请用同一构建的向导或[从原目录继续恢复](#从原目录继续恢复)。已归档待提交配置时，按[归档后的步骤](#归档后继续恢复)选择入口。直接运行 `sh prism.sh up` 会停止，防止误建空库。只在明确放弃首次恢复且尚未创建卷和配置时，才可在新目录执行 `sh prism.sh cancel-restore`。如果恢复已成功，之后启动失败，请在新目录用 `sh prism.sh up` 重试。不要手动删除恢复标记或原卷。

## 离线和故障排查

[发布附件](https://github.com/zhengwn/prism/releases/tag/v0.9.1)中分别提供 `prism-ubuntu-amd64.tar.gz`、`prism-ubuntu-arm64.tar.gz` 和 `SHA256SUMS`。在独立空目录放入对应架构的压缩包和 `SHA256SUMS`。只下载一个架构时，按下例单独验证该文件。ARM64 主机将 `amd64` 改为 `arm64`。

```sh
archive=prism-ubuntu-amd64.tar.gz
awk -v name="$archive" '$2 == name {print}' SHA256SUMS | sha256sum --strict -c - &&
  tar -xzf "$archive" &&
  cd prism-v0.9.1 &&
  sh prism.sh up
```

按需给最后的 `up` 命令附加部署参数。离线管理脚本不提供向导，无参数时按本机默认值或已有配置启动。请勿向它传递 `--interactive` 或 `--non-interactive`。压缩包已含 Prism 镜像，内置代理模式还需要 Docker Hub 的 Caddy 镜像。第一次获取公有证书需要网络。

**本机链接与快照路径**　v0.9.1 使用实际映射到宿主机的端口生成阅读链接。v0.9.0 中已经写入正文的旧绝对链接不会被批量改写，请核对带有端口 8787 的旧链接。文档内优先使用 `#doc/…` 和 `#source/…` 相对路径。新版备份和恢复支持含空格、逗号、冒号和双引号的绝对路径。请使用真实快照目录和文件，避免符号链接。

**路径与端口**　证书目录可以带尾斜杠。恢复请使用各级均无符号链接的规范绝对路径。向导会提示重选浏览器限制的端口。使用自动化参数时请选择[浏览器允许的 Web 端口](https://fetch.spec.whatwg.org/#port-blocking)。`curl` 检查通过后，还要从客户端实际打开网页。

诊断失败时先看 `sh prism.sh status`，核对端口、证书、代理配置和客户端认证方式。证书尚未准备好时可稍后再跑 `sh prism.sh doctor`。服务器通过检查不意味着第三方客户端已兼容。向他人求助时不要粘贴凭据、完整代理配置或包含回调参数的日志。
