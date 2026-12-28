#!/bin/sh
# Ubuntu verification kit. Run from its extracted folder, without sudo.
set -eu
umask 077
unset CDPATH ENV BASH_ENV
cd -P "$(dirname "$0")"
project=prism-verify-20261228-2
gateway="$project-gateway"
volume="${project}_verification-data"
fail() { printf 'Prism: %s\n' "$*" >&2; exit 1; }
compose() { docker compose --env-file /dev/null -p "$project" -f ./compose.yaml "$@"; }
setting() { sed -n 's/^    "'"$1"'": "\([^"]*\)".*/\1/p' compose.yaml; }
ready() { [ -f compose.yaml ] && [ ! -L compose.yaml ] || fail '请先执行 sh prism.sh up 并指定部署模式。'; }
check_image() {
    sha256sum --check --strict --status CONTENTS.sha256 || fail '部署文件校验失败。'
    arch=$(cat architecture)
    image="prism-local:verify-20261228-2-$arch"
    platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
    [ "$platform" = "linux/$arch" ] || fail '请使用与 Docker 主机架构匹配的验证包。'
    existing=$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)
    if [ -z "$existing" ]; then
        docker load -i image.tar.gz
        existing=$(docker image inspect --format '{{.Id}}' "$image")
    fi
    grep -Fxq -- "$existing" image.id || fail '镜像标签对应其他内容，请核对镜像。'
}
generate() {
    # Render without a writable volume first. The second pass creates the
    # secret inside Docker; neither the CLI nor compose.yaml carries it.
    docker run --rm -i --pull never --network none --read-only --log-driver none --user 0:0 \
        --env "PRISM_PROVISION=$provision" "$@" < configure.mjs
}
configure() (
    tmp=$(mktemp -d ./.prepare.XXXXXXXX)
    trap 'rm -rf -- "$tmp"' EXIT
    provision=0
    generate "$image" node --input-type=module - "$@" > "$tmp/compose.yaml"
    docker compose --env-file /dev/null -p "$project" -f "$tmp/compose.yaml" config --quiet
    certs=$(sed -n 's/^    "certs": "\([^"]*\)".*/\1/p' "$tmp/compose.yaml")
    if [ -n "$certs" ]; then
        [ "$(realpath -e "$certs")" = "$certs" ] || fail '请使用独立的绝对证书目录。'
        for f in fullchain.pem privkey.pem; do
            [ -f "$certs/$f" ] && [ ! -L "$certs/$f" ] && [ -s "$certs/$f" ] ||
                fail '请复制 fullchain.pem 和 privkey.pem 的实际文件，不要挂载指向其他目录的符号链接。'
        done
        case "$(stat -c %a "$certs/privkey.pem")" in 400|600) ;; *) fail '证书私钥权限需为 0400 或 0600。' ;; esac
    fi
    if [ -e compose.yaml ] && [ "$action" != reconfigure ]; then
        cmp -s "$tmp/compose.yaml" compose.yaml || fail '已有配置不同。需修改时先 down，再用 reconfigure 指定完整参数。'
        exit 0
    fi
    if grep -q '"PRISM_CONTAINER_GATEWAY"' "$tmp/compose.yaml"; then
        provision=1
        generate --mount "type=volume,source=$gateway,target=/run/prism-gateway" \
            "$image" node --input-type=module - "$@" > "$tmp/generated"
        cmp -s "$tmp/compose.yaml" "$tmp/generated" || fail '生成结果不一致。'
    fi
    mv -f -- "$tmp/compose.yaml" compose.yaml
)
export_proxy() (
    [ "$(setting mode)" = proxy ] || fail '只在 --proxy 模式生成已有代理的配置。'
    case "${1:-}" in nginx|caddy) ;; *) fail '请指定 nginx 或 caddy。' ;; esac
    [ ! -L private ] || fail '代理配置目录无效。'
    mkdir -p private
    chmod 700 private
    tmp=$(mktemp private/.config.XXXXXXXX)
    trap 'rm -f -- "$tmp"' EXIT
    docker run --rm --network none --log-driver none --read-only --user 0:0 --pull never \
        --mount "type=volume,source=$gateway,target=/run/prism-gateway,readonly" \
        "$image" cat "/run/prism-gateway/prism.$1" > "$tmp"
    [ -s "$tmp" ] || fail '未生成代理配置。'
    mv -fT -- "$tmp" "private/prism.$1"
    printf '配置已写入 %s/private/prism.%s，内含代理凭据，切勿公开。\n' "$PWD" "$1"
)
probe() {
    origin=$(setting origin)
    certs=$(setting certs)
    case "$origin" in
        https://*)
            host=${origin#https://}
            set -- --resolve "${host%%:*}:$(setting publicPort):127.0.0.1" "$@"
            if [ -n "$certs" ] && [ -f "$certs/ca.crt" ]; then set -- --cacert "$certs/ca.crt" "$@"; fi ;;
        http://127.0.0.1:*) ;;
        *) return 1 ;;
    esac
    curl -q -sS --noproxy '*' --connect-timeout 3 --max-time 8 "$@"
}
doctor() {
    ready
    origin=$(setting origin)
    result=$(probe -f "$origin/health") || fail '健康检查失败，请检查域名、HTTPS 证书、网关和服务。'
    printf '%s' "$result" | grep -q '"service":"prism"' || fail '健康响应不是 Prism。'
    printf '%s' "$result" | grep -q '"status":"ok"' || fail 'Prism 状态异常。'
    code=$(probe -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$origin/mcp")
    if [ "$(setting mcp)" = true ]; then
        [ "$code" = 401 ] || fail "MCP 匿名请求应拒绝并返回 401，实际为 $code。"
        printf 'MCP 入口 %s/mcp（未授权请求返回 401）\n' "$origin"
    else
        [ "$code" = 404 ] || fail '未启用的 MCP 入口应返回 404。'
        printf 'MCP 已关闭。\n'
    fi
    if [ "$(setting oauth)" = true ]; then
        probe -f "$origin/.well-known/oauth-protected-resource/mcp" | grep -Fq "\"resource\":\"$origin/mcp\"" ||
            fail 'OAuth 资源发现检查失败。'
        probe -f "$origin/.well-known/oauth-authorization-server" | grep -Fq "\"issuer\":\"$origin\"" ||
            fail 'OAuth 授权服务发现检查失败。'
        printf 'OAuth 发现通过。\n'
    fi
    printf 'Web 入口 %s\n' "$origin"
}
setup() { compose exec -T prism node apps/server/dist/owner.js setup; }
restore_snapshot() (
    # The operator's uid need not be the image's uid. Only change ownership
    # on a disposable copy, never on the supplied read-only snapshot.
    [ -f "$restore/snapshot.sqlite" ] && [ -f "$restore/sha256" ] || fail '缺少完整快照。'
    stage=$(docker volume create)
    [ -n "$stage" ] || fail '无法创建恢复临时卷。'
    trap 'docker volume rm "$stage" >/dev/null' EXIT
    docker run --rm --network none --read-only --user 0:0 --pull never \
        --mount "type=bind,source=$restore,target=/input,readonly" -v "$stage:/stage" "$image" sh -ec '
        cd /input
        cp -a snapshot.sqlite sha256 /stage/
        if [ -d attachments ]; then cp -a attachments /stage/; fi
        chown -hR 1000:1000 /stage'
    result=$(docker run --rm --network none --pull never -v "$stage:/snapshot:ro" "$image" \
        node apps/server/dist/maintenance.js rehearse /snapshot)
    case "$result" in *'"schema":16,'*) ;; *) fail '仅接受已核验的 Schema 16 快照，旧版须先单独演练升级。' ;; esac
    compose run --rm --no-deps -T -v "$stage:/snapshot:ro" prism \
        node apps/server/dist/maintenance.js restore /snapshot /data/instance
)
start() {
    check_image
    first=1
    if docker volume inspect "$volume" >/dev/null 2>&1; then first=0; fi
    if [ "${1:-}" = --restore ]; then
        [ "$first" = 1 ] || fail '已有测试卷，拒绝覆盖。'
        [ "$#" -ge 2 ] || fail '请提供快照的绝对路径。'
        restore=$2
        shift 2
        case "$restore" in *','*|*':'*) fail '快照目录路径无效。' ;; /*) ;; *) fail '请提供快照的绝对路径。' ;; esac
        [ -d "$restore" ] && [ ! -L "$restore" ] || fail '快照目录无效。'
    else
        restore=''
    fi
    if [ -e compose.yaml ] || [ -L compose.yaml ]; then
        ready
        if [ "$#" -gt 0 ]; then configure "$@"; fi
    else
        configure "$@"
    fi
    if [ -n "$restore" ]; then
        restore_snapshot
    fi
    compose up -d --wait --wait-timeout 150
    printf '安装目录 %s\n' "$PWD"
    if [ "$(setting mode)" = proxy ]; then
        printf '请在宿主机接入 HTTPS 代理，运行 sh prism.sh proxy-config nginx 或 sh prism.sh proxy-config caddy。\n接入后运行 sh prism.sh doctor，首次使用再执行 sh prism.sh setup。\n'
        return
    fi
    origin=$(setting origin)
    attempt=0
    until probe -f -o /dev/null "$origin/health" 2>/dev/null; do
        attempt=$((attempt+1))
        [ "$attempt" -lt 30 ] || fail '尚未通过入口检查。检查 DNS、端口和证书后运行 sh prism.sh doctor。'
        sleep 3
    done
    doctor
    session=$(probe -f "$origin/api/v1/auth/session")
    case "$session" in
        *'"state":"setup"'*)
            if [ "$first" = 1 ] && [ -t 1 ] && [ -t 2 ]; then
                printf '首次设置码仅限本人使用，10 分钟内有效。\n'
                setup
            else printf '请在安装目录的私有终端运行 sh prism.sh setup 获取设置码。\n'; fi ;;
        *'"state":"anonymous"'*) printf '请使用现有所有者账号登录。\n' ;;
        *) fail '无法核对会话状态。' ;;
    esac
}
action=${1:-help}
if [ "$#" -gt 0 ]; then shift; fi
exec 8>>.prism-operation.lock
flock -n 8 || fail '另一个部署操作正在运行。'
case "$action" in
    up) start "$@" ;;
    reconfigure)
        ready
        [ "$#" -gt 0 ] || fail '请提供完整配置，或 --local 切回本机。'
        active=$(compose ps --all --quiet)
        [ -z "$active" ] || fail '请先运行 sh prism.sh down 保留卷并停止服务。'
        if [ "$1" = --local ]; then
            shift
            [ "$#" = 0 ] || { [ "$#" = 2 ] && [ "$1" = --port ]; } || fail '--local 只可与 --port 同用。'
        fi
        check_image
        configure "$@"
        printf '已更新配置，请执行 sh prism.sh up。\n' ;;
    proxy-config) ready; check_image; export_proxy "$@" ;;
    doctor) doctor ;;
    status) ready; compose ps ;;
    setup) ready; setup ;;
    recover) ready; compose exec -T prism node apps/server/dist/owner.js recover ;;
    check) ready; compose exec -T prism node apps/server/dist/maintenance.js check ;;
    backup)
        ready
        snapshot=$(compose exec -T prism node apps/server/dist/maintenance.js backup)
        case "$snapshot" in /data/instance/backups/*) ;; *) fail '未取得快照路径。' ;; esac
        compose exec -T prism node apps/server/dist/maintenance.js rehearse "$snapshot"
        [ ! -L backups ] || fail '备份目录无效。'
        mkdir -p backups
        chmod 700 backups
        dest=$(mktemp -d "$PWD/backups/verified.XXXXXXXX")
        compose cp "prism:$snapshot/." "$dest"
        # Compose may widen permissions on copied files regardless of umask.
        find "$dest" -type d -exec chmod 700 {} +
        find "$dest" -type f -exec chmod 600 {} +
        [ -s "$dest/snapshot.sqlite" ] && [ -s "$dest/sha256" ] || fail '未得到完整卷外备份。'
        printf '卷外备份 %s\n' "$dest" ;;
    stop) ready; compose stop ;;
    down) ready; compose down ;;
    *) printf '%s\n' 'sh prism.sh up [--restore SNAPSHOT] [--https DOMAIN | --proxy DOMAIN] [--mcp] [--port PORT] [--cert-dir DIR] [--oauth-client ID URI]' \
        'sh prism.sh status|doctor|setup|recover|check|backup|stop|down|reconfigure|proxy-config' >&2; exit 2 ;;
esac
