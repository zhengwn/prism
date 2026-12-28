# Prism Ubuntu Docker 与远程 MCP

预发布 `verify-20261228-3`，工程版本 `0.1.0`，Schema 16。使用独立验证库和合成资料。**已装旧包且需要保留资料时，请先按[迁移步骤](#从旧验证包迁移)操作，再启动第三批。** 新批次使用独立卷，端口与第二批相同。

## 选一种入口

| 使用场景 | 首次安装参数 | 生效范围 |
| --- | --- | --- |
| 本机 Web | 无参数 | 仅 Ubuntu 的 `127.0.0.1:18788`，MCP 关闭 |
| 独立域名，80 和 443 可用 | `--https prism.example.com --mcp` | Caddy 自动申请和续期证书，开放 Web 与受认证的 `/mcp` |
| 有自己的证书 | `--https prism.example.com --cert-dir /srv/prism-tls --mcp` | Caddy 使用指定证书，可选 `--port 8443` |
| 同机已有 Nginx 或 Caddy | `--proxy prism.example.com --mcp` | 保留宿主机现有 TLS 入口，Prism 在宿主机回环端口 18789 等待代理 |

用自己的域名替换下文的 `prism.example.com`，只填小写主机名。不要加协议、路径或端口。使用专用域名根路径。省略 `--mcp` 只启用 Web。远程访问需要用户自行在目标服务器执行对应命令，默认安装不会打开公网端口。

## 一键安装

需要 Ubuntu AMD64 或 ARM64、本地 Docker Engine、支持 `up --wait-timeout` 的 Docker Compose v2、curl、tar、sha256sum、flock 和使用该 Docker 的权限。脚本不安装系统软件，不改防火墙、DNS 或现有反代，不需要 GitHub 登录、Node 或 pnpm。

**自动 HTTPS**　先将域名指向服务器，确保域名解析到可达的地址。安装器发布 IPv4 TCP 80 和 443，如有 AAAA 记录也须确保相应入口可达。两个端口都应空闲并允许外部访问。此模式从 Docker Hub 拉取固定摘要的官方 Caddy，联系证书颁发机构，证书保存在专用卷。原理见 [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)。已有代理占用端口时，请用后面的反代模式。

```sh
curl -fsSL --retry 3 https://github.com/zhengwn/prism/releases/download/verify-20261228-3/install.sh | sh -s -- --https prism.example.com --mcp
```

首次启动会检查服务与本机 HTTPS 入口。交互式终端下首次创建验证卷时显示私密的一次性码，10 分钟内在 `https://prism.example.com` 创建所有者账号。不要把验证码、密码或 API Key 发给别人。若尚未设主且没有收到码，进入安装目录重新生成。

```sh
cd "$HOME/prism-verify-20261228-3"
sh prism.sh doctor
sh prism.sh setup
```

已设主请直接登录。服务地址是 `https://prism.example.com`，Agent 使用 `https://prism.example.com/mcp`。使用自定义 HTTPS 端口时两个地址都要带端口。不需要让外部客户端访问 8787、18788 或 18789。

**先校验再执行**　可在新目录下载公开的脚本和独立校验文件，核对内容后执行。脚本还会验证所选架构的整个压缩包、内部清单与文件摘要。

```sh
base=https://github.com/zhengwn/prism/releases/download/verify-20261228-3
curl -fsSL --retry 3 "$base/install.sh" -o install.sh &&
  curl -fsSL --retry 3 "$base/install.sh.sha256" -o install.sh.sha256 &&
  sha256sum -c install.sh.sha256 &&
  sh install.sh --https prism.example.com --mcp
```

**自备证书**　把实际的 `fullchain.pem` 和 `privkey.pem` 放到独立的绝对目录，私钥权限为 0400 或 0600。不要直接挂载包含外部符号链接的证书目录。若使用私有 CA，可提供 `ca.crt` 供本机检查，客户端也必须信任该 CA。容器只读挂载证书链和私钥这两个文件。自行续期后在安装目录执行 `sh prism.sh down`、`sh prism.sh up` 和 `sh prism.sh doctor`，使新容器挂载替换后的文件。以下示例使用已有下载的脚本。

```sh
sh install.sh --https prism.example.com --cert-dir /srv/prism-tls --port 8443 --mcp
```

该模式只发布所选 HTTPS 端口，默认绑定所有 IPv4 接口。仅本机演练时附加 `--bind 127.0.0.1`。不带 HTTPS 参数时，`sh install.sh` 只启动本机 Web，`--port` 可以修改回环入口端口。

## 使用宿主机反向代理

已有证书和代理时，在 Linux Docker 主机运行下面的命令。该模式使用宿主网络，Prism 只监听 `127.0.0.1:18789` 并校验代理凭据。使用 `--upstream 19789` 可以变更此回环端口。`--port` 指外部的 HTTPS 端口，默认 443。代理须与上游共享宿主机回环网络。普通桥接网络中的另一个容器无法通过它自己的 localhost 访问这个入口。

```sh
curl -fsSL --retry 3 https://github.com/zhengwn/prism/releases/download/verify-20261228-3/install.sh | sh -s -- --proxy prism.example.com --mcp
cd "$HOME/prism-verify-20261228-3"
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

以下命令在 `$HOME/prism-verify-20261228-3` 中运行。相同命令重跑复用当前项目和卷，不会重新生成设置码。已经启用远程模式后，无参数 `up` 沿用已保存配置。

同一台 Docker 主机每批只运行一套验证实例。请从原安装账号、原物理目录和原本机 Docker 上下文运行命令，保留 `compose.yaml`。安装目录或账号不符、数据卷丢失或旧配置缺失时，先找回原安装环境或备份。切勿通过新建同名卷替代原卷。卷标签用于防止误操作，具备 Docker 管理权限的用户仍能管理卷。

| 命令 | 功能 |
| --- | --- |
| `sh prism.sh status`、`sh prism.sh doctor` | 查看容器与核对服务、HTTPS、MCP 和 OAuth 发现状态 |
| `sh prism.sh check` | 检查数据库、索引和历史附件 |
| `sh prism.sh backup` | 创建并演练快照，对复制到宿主机的副本再次演练。只使用命令成功后打印的 `backups/verified.*` 目录，另存到受保护的独立介质。`.pending.*` 为未核验副本 |
| `sh prism.sh recover` | 生成私密的一次性恢复码，仅在需要重置所有者访问时运行 |
| `sh prism.sh stop`、`sh prism.sh up` | 停止并保留容器，或按保存的配置启动 |
| `sh prism.sh down` | 移除本项目容器和网络，保留数据、网关凭据和证书卷 |

更改域名、证书目录、端口、MCP 或 OAuth 客户端时，先备份并 `sh prism.sh down`，再用 `sh prism.sh reconfigure` 给出完整新参数并执行 `sh prism.sh up`。例如 `sh prism.sh reconfigure --https prism.example.com --mcp`。省略旧的 OAuth 登记即取消该配置。已有反代模式需重新导出配置并重载宿主机代理。退出该模式时移除原代理站点。切回本机用 `sh prism.sh reconfigure --local`。不要用 `down -v`。

## 从旧验证包迁移

第三批不自动继承旧卷、代理配置或证书。停止编辑，保留旧包、原始卷和备份。恢复需要额外磁盘空间放置临时副本、恢复演练和新实例。请在新项目第一次启动时指定 `--restore`，放在所有其他参数之前。已有新实例时拒绝覆盖。

**从第二批迁移**　使用[第二批](https://github.com/zhengwn/prism/blob/verify-20261228-2/docs/DEPLOY-VERIFY.md)原安装账号，在旧目录运行以下命令。记录最后打印的 `verified.*` 绝对路径，确认备份命令成功。

```sh
cd "$HOME/prism-verify-20261228-2" && sh prism.sh backup
```

从原目录运行 `sh prism.sh down` 释放端口并保留原卷。使用原有反代时先停用旧站点，准备重新安装生成的配置。把下面的路径、域名替换为实际值，按需换成 `--proxy`、添加自备证书或重新登记 OAuth 客户端。

```sh
curl -fsSL --retry 3 https://github.com/zhengwn/prism/releases/download/verify-20261228-3/install.sh | sh -s -- --restore /absolute/path/to/verified.XXXXXXXX --https prism.example.com --mcp
```

**从第一批迁移**　[第一批](https://github.com/zhengwn/prism/blob/verify-20261228-1/docs/DEPLOY-VERIFY.md)的 `backup` 在卷内生成快照。停止写入，在旧目录执行 `sh prism.sh backup`，再用 `docker compose cp "prism:/data/backups/实际快照名" ./snapshot-copy` 复制完整快照到尚不存在的私有目录。核对 `snapshot.sqlite`、`sha256` 和可能存在的 `attachments/`。按上例将 `--restore` 的值换成该目录的绝对路径。

**验收和回退**　只接受经演练的 Schema 16 快照。更早的 Schema 须先在独立副本上显式升级。恢复保留原所有者密码和历史，撤销恢复副本中的旧连接、会话和验证码，恢复为本机文件存储。安装完成后在新目录运行 `sh prism.sh doctor` 和 `sh prism.sh check`。登录核对文档、历史引文和附件，重新给 A、B 签发授权。回退时停止新项目，恢复旧代理配置，再从原目录执行 `sh prism.sh up`。原库的旧授权未随新库撤销，请单独核对。旧实例不包含切换后写入的新数据，避免同时改写两套库。

**恢复中断**　修正快照、参数或磁盘空间后，用相同的 `--restore` 请求重试。`.restore-pending` 存在时无参数启动会停止，防止误建空库。只在明确放弃首次恢复且尚未创建卷和配置时，才可在新目录执行 `sh prism.sh cancel-restore`。如果恢复已成功，之后启动失败，请在新目录用 `sh prism.sh up` 重试。不要手动删除恢复标记或原卷。

## 离线和故障排查

[预发布附件](https://github.com/zhengwn/prism/releases/tag/verify-20261228-3)中分别提供 `prism-ubuntu-amd64.tar.gz`、`prism-ubuntu-arm64.tar.gz` 和 `SHA256SUMS`。下载对应压缩包及校验文件，在独立空目录校验后解压，进入 `prism-verify-20261228-3`，将上述 `sh install.sh` 替换为 `sh prism.sh up`。压缩包已含 Prism 镜像，内置代理模式还需要 Docker Hub 的 Caddy 镜像。第一次获取公有证书需要网络。

诊断失败时先看 `sh prism.sh status`，核对端口、证书、代理配置和客户端认证方式。证书尚未准备好时可稍后再跑 `sh prism.sh doctor`。服务器通过检查不意味着第三方客户端已兼容。向他人求助时不要粘贴凭据、完整代理配置或包含回调参数的日志。
