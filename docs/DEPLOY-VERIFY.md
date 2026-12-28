# Prism Ubuntu Docker 部署验证

测试标签为 `verify-20261228-1`，工程版本为 `0.1.0`，数据库使用 Schema 16。仅用于验证，不是 1.0.0 正式版。请使用虚构资料和新测试卷，保留原有服务、镜像、数据卷和备份。

## 下载

使用安装了 Docker Engine 和 Docker Compose v2 的 Ubuntu 主机，当前账号须有权运行 Docker。包内已经有镜像，无需在服务器安装 Node、pnpm 或编译源码。请确认该主机的 Docker 守护进程是你要测试的本地 Linux 实例。

在[私有仓库的预发布页](https://github.com/zhengwn/prism/releases/tag/verify-20261228-1)下载与 Docker 主机架构对应的包和 `SHA256SUMS`。GitHub 自动附带的 Source code 是源码。可以在已登录 GitHub 的电脑上下载后把两个文件复制到 Ubuntu 的新目录。

| Ubuntu 架构 | 部署包 |
| --- | --- |
| amd64 / x86_64 | `prism-ubuntu-amd64.tar.gz` |
| arm64 / aarch64 | `prism-ubuntu-arm64.tar.gz` |

如果 Ubuntu 已安装 GitHub CLI 且已用有仓库读取权的账号登录，可直接在新目录运行下面的命令。不要把访问令牌写进命令行或 Compose 文件。

```sh
arch=$(dpkg --print-architecture)
gh release download verify-20261228-1 --repo zhengwn/prism \
  --pattern "prism-ubuntu-$arch.tar.gz" --pattern SHA256SUMS
```

## 启动和首次登录

在同一下载目录运行。核对校验输出中包含所下载压缩包的文件名和 OK。任何一步报错都请先停止，尤其是校验不通过、镜像架构不一致或端口已被占用时。

```sh
arch=$(dpkg --print-architecture)
sha256sum --check --ignore-missing SHA256SUMS &&
  tar -xzf "prism-ubuntu-$arch.tar.gz" &&
  cd prism-verify-20261228-1 &&
  sh prism.sh up
```

`up` 核对内部文件摘要与 Docker 架构，载入或复用已核对的本地镜像，启动独立 Compose 项目并等待健康检查。项目名固定为 `prism-verify-20261228-1`，使用专用的 `verification-data` 卷。重复运行会复用此测试卷。不要把其他项目或真实库挂到这里。

首次启动后在解压目录运行以下命令。

```sh
sh prism.sh status
curl -fsS http://127.0.0.1:18787/health
sh prism.sh setup
```

健康结果应包含 `"service":"prism"`、`"version":"0.1.0"` 和 `"status":"ok"`。最后一条命令仅用于首次设置所有者，输出的私密一次性码 10 分钟内有效。在 Web 页面输入该码，自行创建用户名和 15–128 字符的密码。已有账号时直接登录，不再运行 `setup`。没有预设管理员密码。

## 打开页面

服务只绑定 Ubuntu 主机的 `127.0.0.1:18787`。在该机浏览器打开 [Prism](http://127.0.0.1:18787)。若 Ubuntu 是你的远程测试机，可在自己的电脑上使用已有 SSH 访问权建立仅本机可用的隧道，将示例中的账号和主机替换为实际值。

```sh
ssh -N -L 127.0.0.1:18787:127.0.0.1:18787 user@ubuntu-host
```

保持 SSH 窗口开启，在自己电脑的浏览器打开同一地址。关闭 SSH 窗口即可停止转发。无需给 18787 开公网入口。此包用于 Web、持久化和维护验证。容器入口不启用 MCP 或 HTTPS 网关，不能用它验收真实云端 Agent 交接。

## 验证、备份和停止

1. 新建 Markdown 文档，编辑两次，核对历史、中文检索和附件。原始资料追加快照后，核对已有引文仍指向原快照。
2. 运行 `sh prism.sh check` 核对当前库。运行 `sh prism.sh backup`，记下容器内的完整快照目录。可按需把快照复制到卷外的私有位置，限制访问。测试包未开启自动备份或删除策略。
3. 运行 `sh prism.sh down` 后再运行 `sh prism.sh up`，用原账号登录并复查数据。停止但保留容器可用 `sh prism.sh stop`。这些命令均保留测试卷。
4. 需要日志时，在解压目录执行 `docker compose -p prism-verify-20261228-1 -f compose.yaml logs --tail 100 prism`。分享前移除任何敏感信息。

本次验证不要求升级已有库。若测试失败，停止验证项目即可，原实例不受影响。不要在验证卷上运行 `down -v`。若日后单独评估旧库升级，应先复核直接修订授权、在旧版做完整备份并保存到独立介质，再使用隔离副本显式升级。回退时以升级前备份恢复到新位置，配套旧程序核对。旧程序不能直接打开 Schema 16 的库。参见[对应标签的运维说明](https://github.com/zhengwn/prism/blob/verify-20261228-1/docs/OPERATIONS.md)。
