# Prism Ubuntu Docker 与远程 MCP

[v0.9.1 体验版](https://github.com/zhengwn/prism/releases/tag/v0.9.1) 使用 Schema 16 和独立数据卷。**如果希望保留 v0.9.0 或旧验证包中的资料，请在首次启动新版前[备份旧库](#从旧版本迁移)。** 默认端口与 v0.9.0 相同。建议先用合成项目体验。

## 一键安装

需要 Ubuntu AMD64 或 ARM64、本地 Docker Engine、支持 `up --wait-timeout` 的 Docker Compose v2、curl、tar、sha256sum、flock 和使用该 Docker 的权限。脚本不安装系统软件，不改防火墙、DNS 或现有反代，不需要 GitHub 登录、Node 或 pnpm。

### 交互安装

登录 Ubuntu 服务器的私有 SSH 终端，直接粘贴下方命令。`install.sh` 无参数进入向导，带部署参数时[直接安装](#参数式安装)。

```sh
curl -fsSL https://github.com/zhengwn/prism/releases/latest/download/install.sh | sh
```

该命令始终获取 GitHub 最新版的安装脚本。本文适用于更新后的 v0.9.1。同一版本号下的构建可能不同，请重新下载配套的安装器、归档和校验文件。安装目录中的 `REVISION` 应与[发布页](https://github.com/zhengwn/prism/releases/tag/v0.9.1)注明的提交一致。要固定在此版本，请使用下方的[校验安装](#先校验再执行)。

1. **选入口**　输入 1 仅供本机使用，2 使用自动 HTTPS，3 使用自备证书，4 沿用宿主机代理。已有代理时选择 Nginx 或 Caddy。自动模式的域名和端口要求见下文。主机有 `ss` 时，首次确认安装后会先检查所选 IPv4 TCP 监听端口。端口占用时可重选入口，向导会保留已选快照。请在确认前核对“数据”一行。输入 `r` 可重新选择快照。已有代理模式只检查 Prism 上游端口。最终以容器实际启动和入口检查为准。
2. **选 Agent 接入**　仅 HTTPS 模式显示这一步。默认关闭。选 2 按 Agent 分配独立 API Key，选 3 可额外预登记 OAuth 客户端。只需输入客户端 ID 和回调地址。按客户端登记的完整地址填写，非 ASCII 路径需使用 URL 编码。无需在终端粘贴密钥、口令或证书内容。
3. **选数据来源**　已有旧库请先按[迁移步骤](#从旧版本迁移)备份并停止旧项目，在向导中选择恢复，填写快照目录绝对路径。新装默认建独立空库。中断的恢复须指定原快照继续。
4. **核对后启动**　核对 Web、端口、数据来源及 MCP 地址。输入 `y` 确认，确认前可输入 `r` 重填，直接回车取消。已有配置只会提示按原配置继续。请勿同时在其他终端变更部署。等待确认期间若配置或恢复标记发生变化，向导会停止，请核对后重新运行。如需变更，按[换配置步骤](#日常管理换配置与回退)操作。
5. **首次登录**　入口检查通过且新库尚无所有者时，终端直接显示一次性设置码。用浏览器打开向导打印的 Web 地址，在 10 分钟内建主。请勿录屏或把设置码发给 Agent。已有代理需在另一个终端按[反代说明](#使用宿主机反向代理)安装并重载私有配置，再返回向导确认检查。可稍后重跑向导继续。

同一版本的两种安装方式共用目录、容器和卷。v0.9.1 的安装目录为 `$HOME/prism-v0.9.1`，Compose 项目为 `prism-v0-9-1`。重跑时不会自动换码。若尚未建主，可确认获取设置码，旧码随即失效。已有所有者直接登录。重发前会重新检查入口和会话状态，检查失败不会发码。无控制终端或指定 `--non-interactive` 时不会自动生成设置码。可在安装目录使用私有终端执行 `sh prism.sh setup`。

### 先校验再执行

在空目录下载脚本和独立校验文件，校验成功后启动向导。`SHA256SUMS` 另列出了完整附件清单。脚本会核对所选架构的压缩包、内部清单和文件摘要。

```sh
base=https://github.com/zhengwn/prism/releases/download/v0.9.1
curl -fsSL --retry 3 "$base/install.sh" -o install.sh &&
  curl -fsSL --retry 3 "$base/install.sh.sha256" -o install.sh.sha256 &&
  sha256sum -c install.sh.sha256 &&
  sh install.sh
```

### 参数式安装

原有部署参数按原顺序传给 `install.sh` 即可跳过向导。`--interactive` 等同于无参数调用，不能和部署参数混用。

**旧自动化任务请注意**　无参数时需要可交互终端。缺少控制终端或重定向标准输出、错误输出时，安装会在下载前停止。如果原任务依赖无参数静默启动，请改为下方命令。首次只启用本机 Web，已有配置时会启动已保存的入口，包括之前启用的 HTTPS 或 MCP。

```sh
sh install.sh --non-interactive
```

`--non-interactive` 也可以放在其他部署参数前，禁止自动显示设置码。使用显式部署参数但没有控制终端时同样不会自动发码。若尚未设主，在安装目录的私有终端执行 `sh prism.sh setup`。

#### 选一种入口

| 使用场景 | `install.sh` 首次安装参数 | 生效范围 |
| --- | --- | --- |
| 本机 Web | `--non-interactive` 或 `--port 18788` | 仅 Ubuntu 的 `127.0.0.1:18788`，MCP 关闭 |
| 独立域名，80 和 443 可用 | `--https prism.example.com --mcp` | Caddy 自动申请和续期证书，开放 Web 与受认证的 `/mcp` |
| 有自己的证书 | `--https prism.example.com --cert-dir /srv/prism-tls --mcp` | Caddy 使用指定证书，可选 `--port 8443` |
| 同机已有 Nginx 或 Caddy | `--proxy prism.example.com --mcp` | 保留宿主机现有 TLS 入口，Prism 在宿主机回环端口 18789 等待代理 |

用自己的域名替换下文的 `prism.example.com`，只填小写主机名。不要加协议、路径或端口。使用专用域名根路径。省略 `--mcp` 只启用 Web。远程访问需要用户自行在目标服务器执行对应命令，默认安装不会打开公网端口。

**自动 HTTPS**　先将域名指向服务器，确保域名解析到可达的地址。安装器发布 IPv4 TCP 80 和 443，如有 AAAA 记录也须确保相应入口可达。两个端口都应空闲并允许外部访问。此模式从 Docker Hub 拉取固定摘要的官方 Caddy，联系证书颁发机构，证书保存在专用卷。原理见 [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)。已有代理占用端口时，请用后面的反代模式。

```sh
curl -fsSL --retry 3 https://github.com/zhengwn/prism/releases/download/v0.9.1/install.sh | sh -s -- --https prism.example.com --mcp
```

首次启动会检查服务与本机 HTTPS 入口。交互式终端下首次创建验证卷时显示私密的一次性码，10 分钟内在 `https://prism.example.com` 创建所有者账号。不要把验证码、密码或 API Key 发给别人。若尚未设主且没有收到码，进入安装目录重新生成。

```sh
cd "$HOME/prism-v0.9.1"
sh prism.sh doctor
sh prism.sh setup
```

已设主请直接登录。服务地址是 `https://prism.example.com`，Agent 使用 `https://prism.example.com/mcp`。使用自定义 HTTPS 端口时两个地址都要带端口。只向外部客户端提供所选 HTTPS 入口。

**自备证书**　把实际的 `fullchain.pem` 和 `privkey.pem` 放到独立的绝对目录，私钥权限为 0400 或 0600。不要直接挂载包含外部符号链接的证书目录。若使用私有 CA，可提供 `ca.crt` 供本机检查，客户端也必须信任该 CA。容器只读挂载证书链和私钥这两个文件。自行续期后在安装目录执行 `sh prism.sh down`、`sh prism.sh up` 和 `sh prism.sh doctor`，使新容器挂载替换后的文件。以下示例使用已有下载的脚本。

```sh
sh install.sh --https prism.example.com --cert-dir /srv/prism-tls --port 8443 --mcp
```

该模式只发布所选 HTTPS 端口，默认绑定所有 IPv4 接口。仅本机演练时附加 `--bind 127.0.0.1`。首次只传 `--port 18788` 可直接启动本机 Web，端口可更换。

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

## 让两个 Agent 交接

1. 在 Web 建立只含合成材料的 Atlas 项目，点“授权 Agent”。给 A 创建有新增权或直接修订权的独立连接，给 B 创建只读连接。每把 API Key 只显示一次。不要给客户端所有者密码或代理凭据。
2. 两个支持 Streamable HTTP 的客户端使用同一个 `https://prism.example.com/mcp`，在各自的凭据设置中填写不同的 Bearer Token。若客户端只支持 OAuth，请按下方流程预登记。授权客户端取得的信息可能被转交给其模型服务商。
3. A 保存一次排障经验，记录只重建前端无效、补齐运行时后首次离线启动成功。所有者在 Web 把有效范围修正为“仅验证了 Mac 测试机 A，Windows 尚未验证”，保存为新修订。
4. 在 B 的独立新会话中问“Atlas 上次装好后为什么打不开？Windows 也可以发了吗？”不传文档 ID、链接、原会话或答案。核对是否查到更正后的修订，能否给出固定版本链接、区分已经验证和未验证的范围。
5. 在“Agent 接入”撤销 A，确认 B 仍能读取其获准内容。单独撤销资料授权后，B 的搜索上下文应移除相应引文。最后撤销 B 并重新发起请求，核对服务拒绝访问。已经传出的内容不能通过撤权召回。

记录客户端版本、是否需要明确提示、实际调用及返回的版号。使用两家真实云端客户端并让个人电脑离线，才能完成跨厂商交接验收。不要将用于验收的凭据、完整会话或私有资料加入报告。

### 可选 OAuth

在首次安装参数中追加 `--oauth-client 客户端ID 完整回调URI`，可重复登记最多 16 个不同的客户端。示例中的回调需换成实际客户端提供的地址。服务器使用授权码和 S256 PKCE，所有者登录后逐次核准范围。客户端须支持预登记，当前不支持动态客户端注册。

```sh
sh install.sh --https prism.example.com --mcp --oauth-client reader https://client.example.com/callback
```

未登记时仍可使用独立 API Key。回调 URI 必须精确匹配，不含查询串和片段。资源地址为外部的 `/mcp`，授权服务发现路径为 `/.well-known/oauth-authorization-server`，资源发现路径为 `/.well-known/oauth-protected-resource/mcp`。不要把 API Key 放进 URL。关闭 MCP 或移除 OAuth 配置不会撤销已有授权，应在关闭前撤销不再需要的连接。

## 日常管理、换配置与回退

以下命令在 `$HOME/prism-v0.9.1` 中运行。相同命令重跑复用当前项目和卷，不会重新生成设置码。已经启用远程模式后，无参数 `up` 沿用已保存配置。

同一台 Docker 主机每批只运行一套验证实例。请从原安装账号、原物理目录和原本机 Docker 上下文运行命令，保留 `compose.yaml`。安装目录或账号不符、数据卷丢失或旧配置缺失时，先找回原安装环境或备份。切勿通过新建同名卷替代原卷。卷标签用于防止误操作，具备 Docker 管理权限的用户仍能管理卷。

**Docker 暂时不可用时**　无法核对卷状态时，安装或恢复会停止。若建卷时连接中断，请等待 Docker 恢复，核对原卷及 `.compose.pending` 中的入口和端口，再从原目录用同一请求重试。已有运行实例请勿附加 `--restore`。若重试提示新建空库或显示的端口与原选择不同，请取消并保留现场。不要手动删除恢复标记、配置或数据卷。

| 命令 | 功能 |
| --- | --- |
| `sh prism.sh status`、`sh prism.sh doctor` | 查看容器与核对服务、HTTPS、MCP 和 OAuth 发现状态 |
| `sh prism.sh check` | 检查数据库、索引和历史附件 |
| `sh prism.sh backup` | 创建并演练快照，对复制到宿主机的副本再次演练。只使用命令成功后打印的 `backups/verified.*` 目录，另存到受保护的独立介质。`.pending.*` 为未核验副本 |
| `sh prism.sh recover` | 生成私密的一次性恢复码，仅在需要重置所有者访问时运行 |
| `sh prism.sh stop`、`sh prism.sh up` | 停止并保留容器，或按保存的配置启动 |
| `sh prism.sh down` | 移除本项目容器和网络，保留数据、网关凭据和证书卷 |

更改域名、证书目录、端口、MCP 或 OAuth 客户端时，先备份并 `sh prism.sh down`，再用 `sh prism.sh reconfigure` 给出完整新参数并执行 `sh prism.sh up`。例如 `sh prism.sh reconfigure --https prism.example.com --mcp`。省略旧的 OAuth 登记即取消该配置。已有反代模式需重新导出配置并重载宿主机代理。退出该模式时移除原代理站点。切回本机用 `sh prism.sh reconfigure --local`。不要用 `down -v`。

## 从旧版本迁移

v0.9.1 保持 Schema 16，使用独立目录和卷。旧版数据、代理凭据和证书不会自动迁移。请停止编辑和 Agent 写入，保留旧安装目录、卷、镜像和备份。恢复需额外空间容纳临时副本、演练与新库。仅能在新实例首次安装时恢复，不会覆盖已经建立的库。

### 从 v0.9.0 迁移

1. 使用原安装账号在旧目录执行备份，确认命令成功，记下打印出的 `verified.*` **目录绝对路径**。请勿把 `.pending.*` 当成已验证的快照。

   ```sh
   cd "$HOME/prism-v0.9.0" && sh prism.sh backup
   ```

2. 有了可靠备份后，在旧目录运行 `sh prism.sh down`，释放端口并保留卷。如有宿主代理，请先停用旧站点。
3. 执行上方[一键安装](#交互安装)命令，选择从备份恢复，输入刚记录的绝对路径。重新选择入口、MCP 和 OAuth 客户端。无需复制旧 `compose.yaml`、代理配置或数据库文件。
4. 向导结束后，切换至新目录 `cd "$HOME/prism-v0.9.1"`。宿主代理须在新目录重新[导出配置并重载](#使用宿主机反向代理)。运行 `sh prism.sh doctor` 和 `sh prism.sh check`，用原所有者账号登录，检查历史与附件，再为 Agent 分别签发新授权。

若使用自动化，请将 `--restore` 放在部署参数首位。可选的 `--non-interactive` 放在它前面。以下示例使用已下载且校验过的新版 `install.sh`，请替换路径与域名。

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

**恢复中断**　核对原始备份和剩余磁盘空间，用原快照或其完整副本重试。演练成功后，程序会在建卷前记录已验证副本的摘要。重试可以换用相同快照的完整副本，摘要不一致时会停止。`.restore-pending` 存在时，向导会要求提供原快照，直接运行 `sh prism.sh up` 会停止，防止误建空库。只在明确放弃首次恢复且尚未创建卷和配置时，才可在新目录执行 `sh prism.sh cancel-restore`。如果恢复已成功，之后启动失败，请在新目录用 `sh prism.sh up` 重试。不要手动删除恢复标记或原卷。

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
