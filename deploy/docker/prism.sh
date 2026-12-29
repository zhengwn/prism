#!/bin/sh
# Linux Docker deployment kit. Run from its extracted folder, without sudo.
set -eu
umask 077
unset CDPATH ENV BASH_ENV
cd -P "$(dirname "$0")"
project=prism-v0-9-1
gateway="$project-gateway"
volume="${project}_verification-data"
fail() { printf 'Prism: %s\n' "$*" >&2; exit 1; }
compose() { docker compose --env-file /dev/null -p "$project" -f ./compose.yaml "$@"; }
setting() { sed -n 's/^    "'"$1"'": "\([^"]*\)".*/\1/p' "${2:-compose.yaml}"; }
local_engine() {
    for tool in docker flock id sha256sum cut; do
        command -v "$tool" >/dev/null 2>&1 || fail "缺少 $tool。请检查安装账号的 PATH。"
    done
    endpoint=${DOCKER_HOST:-}
    if [ -z "$endpoint" ] || [ -n "${DOCKER_CONTEXT:-}" ]; then
        endpoint=$(docker context inspect --format '{{(index .Endpoints "docker").Host}}') ||
            fail '无法检查 Docker 上下文。'
    fi
    case "$endpoint" in unix:///*) ;; *) fail '请使用本机 Docker Unix socket，检查 DOCKER_HOST 和 DOCKER_CONTEXT。' ;; esac
    if [ "$action" != cancel-restore ]; then
        docker compose version >/dev/null 2>&1 || fail '需要 Docker Compose 插件，请先确认 docker compose version 可用。'
    fi
}
# The offline archive can be used without install.sh. Check before creating
# restore markers, loading images or writing deployment configuration.
deployment_tools() {
    for tool in "$@"; do
        command -v "$tool" >/dev/null 2>&1 || fail "缺少 $tool。请安装该命令或检查安装账号的 PATH。"
    done
    platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') ||
        fail '无法连接本机 Docker。请检查服务和当前账号权限。'
    case "$platform" in linux/amd64|linux/arm64) ;; *) fail 'Docker 服务端需为 linux/amd64 或 linux/arm64。' ;; esac
    [ "$platform" = "linux/$(cat architecture)" ] || fail '请使用与 Docker 主机架构匹配的安装包。'
    printf '%s  /dev/null\n' e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
        sha256sum --check --strict --status - 2>/dev/null ||
        fail 'sha256sum 需要 --check --strict --status。请在 PATH 中优先使用 GNU coreutils，部分 BusyBox 版本不支持。'
    case "$action" in
        up|reconfigure)
            docker compose up --help | grep -Eq '(^|[[:space:]])--wait-timeout([[:space:]=]|$)' ||
                fail '请更新 Docker Compose 插件，使 docker compose up 支持 --wait-timeout。'
            [ "$(realpath -e / 2>/dev/null)" = / ] || fail '需要 realpath -e。请使用 GNU coreutils。'
            stat -c %a /dev/null 2>/dev/null | grep -Eq '^[0-7]+$' ||
                fail '需要 stat -c %a。请使用 GNU coreutils。' ;;
        backup)
            find /dev/null -mindepth 0 -maxdepth 0 -exec true {} + >/dev/null 2>&1 ||
                fail 'find 需要 -mindepth、-maxdepth 和 -exec ... +。请使用 GNU findutils。' ;;
        proxy-config)
            mv -fT --help >/dev/null 2>&1 || fail '需要 mv -fT。请使用 GNU coreutils。' ;;
    esac
}
# Compose project names are global to a daemon, even across Linux accounts.
# Bind each kit to its original operator and physical directory. The label
# prevents accidental takeover; it is not an authorization credential.
owns_volume() {
    actual=$(docker volume inspect --format '{{index .Labels "io.prism.install"}}' "$1") ||
        fail '部署卷不可用，请核对 Docker 上下文、挂载和备份，不自动新建空卷。'
    [ "$actual" = "$owner" ] || fail '同名卷属于其他安装目录或账号，请从原目录管理。'
}
claim_volume() {
    docker volume create --label "io.prism.install=$owner" "$1" >/dev/null
    owns_volume "$1"
}
ready() {
    [ -f compose.yaml ] && [ ! -L compose.yaml ] || fail '请先执行 sh prism.sh up 并指定部署模式。'
    owns_volume "$volume"
}
has_data_volume() {
    # A failed inspect can also mean the daemon is temporarily unavailable.
    # Only an actual listing can establish that this is a new installation.
    volumes=$(docker volume ls --format '{{.Name}}') || fail '无法核对 Docker 数据卷，请稍后重试。'
    # This function is called in conditionals, where set -e cannot protect
    # us. Only grep's explicit "no match" may authorize the no-volume path.
    printf '%s\n' "$volumes" | grep -Fxq "$volume" || {
        [ "$?" -eq 1 ] || fail '无法核对 Docker 数据卷，请检查 grep 是否支持 -Fxq 后重试。'
        return 1
    }
}
verify_certs() {
    [ -n "$1" ] || return 0
    [ "$(realpath -e "$1")" = "$1" ] || fail '请使用独立的绝对证书目录。'
    for f in fullchain.pem privkey.pem; do
        [ -f "$1/$f" ] && [ ! -L "$1/$f" ] && [ -s "$1/$f" ] ||
            fail '请复制 fullchain.pem 和 privkey.pem 的实际文件，不要挂载指向其他目录的符号链接。'
    done
    case "$(stat -c %a "$1/privkey.pem")" in 400|600) ;; *) fail '证书私钥权限需为 0400 或 0600。' ;; esac
}
check_image() {
    sha256sum --check --strict --status CONTENTS.sha256 || fail '部署文件校验失败。'
    arch=$(cat architecture)
    image="prism-local:v0.9.1-$arch"
    [ "$platform" = "linux/$arch" ] || fail '请使用与 Docker 主机架构匹配的安装包。'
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
        --env "PRISM_PROVISION=$provision" --env "PRISM_ROUTE_ID=$route" "$@" < configure.mjs
}
configure() (
    tmp=$(mktemp -d ./.prepare.XXXXXXXX)
    trap 'rm -rf -- "$tmp"' EXIT
    # A dropped request can leave validated settings before the data volume
    # exists. Reuse the route ID so a retry can compare the entire rendering.
    pending=no
    if [ -f compose.yaml ] && [ "$action" != reconfigure ]; then
        route=$(setting routeId)
    elif [ "$first" = 1 ] && { [ -e .compose.pending ] || [ -L .compose.pending ]; }; then
        [ -f .compose.pending ] && [ ! -L .compose.pending ] && [ -s .compose.pending ] ||
            fail '待提交配置无效，请核对原安装目录。'
        pending=yes
        route=$(setting routeId .compose.pending)
    else
        route=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    fi
    [ "${#route}" = 32 ] || fail '缺少有效的部署标识。'
    provision=0
    generate "$image" node --input-type=module - "$@" > "$tmp/compose.yaml"
    if [ "$pending" = yes ]; then
        cmp -s "$tmp/compose.yaml" .compose.pending ||
            fail '与待提交配置不一致，已停止。请核对 .compose.pending，按原参数重试，尤其是 --bind 和 --upstream。确需换配置时先运行 sh prism.sh archive-pending。'
    fi
    docker compose --env-file /dev/null -p "$project" -f "$tmp/compose.yaml" config --quiet
    certs=$(sed -n 's/^    "certs": "\([^"]*\)".*/\1/p' "$tmp/compose.yaml")
    verify_certs "$certs"
    if [ -e compose.yaml ] && [ "$action" != reconfigure ]; then
        # Keep the original file byte-for-byte, including its final newline.
        # Only the exact marker emitted by the earlier installer may differ.
        if ! cmp -s "$tmp/compose.yaml" compose.yaml; then
            sed 's/^        "PRISM_DOCKER_INSTALLER": "1",$/        "PRISM_UBUNTU_INSTALLER": "1",/' \
                "$tmp/compose.yaml" > "$tmp/legacy.yaml"
            cmp -s "$tmp/legacy.yaml" compose.yaml || fail '已有配置不同。需修改时先 down，再用 reconfigure 指定完整参数。'
        fi
        exit 0
    fi
    if grep -q '"PRISM_CONTAINER_GATEWAY"' "$tmp/compose.yaml"; then
        claim_volume "$gateway"
        if grep -q '"mode": "https"' "$tmp/compose.yaml"; then claim_volume "${project}_caddy-data"; fi
        provision=1
        generate --mount "type=volume,source=$gateway,target=/run/prism-gateway" \
            "$image" node --input-type=module - "$@" > "$tmp/generated"
        cmp -s "$tmp/compose.yaml" "$tmp/generated" || fail '生成结果不一致。'
    fi
    if [ "$first" = 1 ]; then
        # Keep the validated settings if Docker creates the volume but its
        # response is lost. A later up may only finish this same install.
        [ ! -L .compose.pending ] || fail '待发布的配置路径无效。'
        if [ "$pending" = yes ]; then
            [ -f .compose.pending ] && cmp -s "$tmp/compose.yaml" .compose.pending ||
                fail '待提交配置已变化，请重新核对。'
        else
            [ ! -e .compose.pending ] || fail '待提交配置已变化，请重新核对。'
        fi
        mv -f -- "$tmp/compose.yaml" .compose.pending
        claim_volume "$volume"
        mv -- .compose.pending compose.yaml
    else
        owns_volume "$volume"
        mv -f -- "$tmp/compose.yaml" compose.yaml
    fi
)
export_proxy() (
    [ "$(setting mode)" = proxy ] || fail '只在 --proxy 模式生成已有代理的配置。'
    case "${1:-}" in nginx|caddy) ;; *) fail '请指定 nginx 或 caddy。' ;; esac
    owns_volume "$gateway"
    [ ! -L private ] || fail '代理配置目录无效。'
    mkdir -p private
    chmod 700 private
    tmp=$(mktemp private/.config.XXXXXXXX)
    trap 'rm -f -- "$tmp"' EXIT
    docker run --rm --network none --log-driver none --read-only --user 0:0 --pull never \
        --mount "type=volume,source=$gateway,target=/run/prism-gateway,readonly" \
        "$image" cat "/run/prism-gateway/prism.$1" > "$tmp"
    grep -Fq "X-Prism-Gateway $(setting routeId)" "$tmp" || fail '代理配置与当前部署不匹配，请检查网关卷。'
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
oauth_discovery() (
    # Check the same discovery chain as an unconfigured client. No registration
    # is submitted and no client ID or callback is needed for a health check.
    resource_url=$origin/.well-known/oauth-protected-resource/mcp
    printf '%s\n' "$1" | grep -i '^www-authenticate:[[:space:]]*Bearer ' |
        grep -Fq "resource_metadata=\"$resource_url\"" ||
        fail 'MCP 未返回当前服务的 OAuth 发现地址，请检查反向代理。'
    resource=$(probe -f -w '|%{http_code}' "$resource_url") || fail 'OAuth 资源发现检查失败。'
    server=$(probe -f -w '|%{http_code}' "$origin/.well-known/oauth-authorization-server") ||
        fail 'OAuth 授权服务发现检查失败。'
    [ "${resource##*|}" = 200 ] && [ "${server##*|}" = 200 ] || fail 'OAuth 发现入口应直接返回 200。'
    # Parse JSON with the bundled runtime, without requiring jq or Node on the host.
    printf '%s\000%s' "${resource%|200}" "${server%|200}" | compose exec -T prism node -e '
        try {
            const [resource, server] = require("node:fs").readFileSync(0, "utf8").split("\0").map(value => JSON.parse(value));
            const origin = process.argv[1];
            if (resource.resource !== origin + "/mcp" || !Array.isArray(resource.authorization_servers)
                || resource.authorization_servers.length !== 1 || resource.authorization_servers[0] !== origin
                || server.issuer !== origin || server.registration_endpoint !== origin + "/register"
                || server.authorization_endpoint !== origin + "/auth" || server.token_endpoint !== origin + "/token"
                || !Array.isArray(server.code_challenge_methods_supported)
                || !server.code_challenge_methods_supported.includes("S256")) process.exit(1);
        } catch { process.exit(1); }
    ' "$origin" || fail 'OAuth 发现或自动注册入口不匹配，请核对镜像及代理配置。'
    printf 'OAuth 发现通过，已公布自动注册入口。\n'
)
doctor() {
    ready
    origin=$(setting origin)
    container=$(compose ps --status running --quiet prism)
    [ -n "$container" ] || fail '当前项目的 Prism 容器未运行。'
    active=$(docker inspect --format '{{.State.Health.Status}} {{.Image}}' "$container")
    [ "${active%% *}" = healthy ] && grep -Fxq -- "${active#* }" image.id ||
        fail '当前项目的容器不健康或镜像不匹配。'
    if [ "$(setting mode)" = https ]; then
        proxy=$(compose ps --status running --quiet caddy)
        [ -n "$proxy" ] || fail '当前项目的 Caddy 容器未运行。'
    fi
    result=$(probe -fi "$origin/health") || fail '健康检查失败，请检查域名、HTTPS 证书、网关和服务。'
    printf '%s' "$result" | grep -q '"service":"prism"' || fail '健康响应不是 Prism。'
    printf '%s' "$result" | grep -q '"status":"ok"' || fail 'Prism 状态异常。'
    if [ "$(setting mode)" != local ]; then
        route=$(setting routeId)
        [ "${#route}" = 32 ] && printf '%s\n' "$result" | tr -d '\r' | grep -iFxq "X-Prism-Gateway: $route" ||
            fail 'HTTPS 入口未指向当前网关配置。请重新导出、安装并重载代理配置。'
    fi
    response=$(probe -D - -o /dev/null -w '|%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$origin/mcp")
    code=${response##*|}
    if [ "$(setting mcp)" = true ]; then
        [ "$code" = 401 ] || fail "MCP 匿名请求应拒绝并返回 401，实际为 $code。"
        printf 'MCP 入口 %s/mcp（未授权请求返回 401）\n' "$origin"
        oauth_discovery "$response"
    else
        [ "$code" = 404 ] || fail '未启用的 MCP 入口应返回 404。'
        printf 'MCP 已关闭。\n'
    fi
    printf 'Web 入口 %s\n' "$origin"
}
setup() { compose exec -T prism node apps/server/dist/owner.js setup; }
valid_digest() {
    [ "${#1}" = 64 ] && printf '%s\n' "$1" | LC_ALL=C grep -Eq '^[0-9a-f]{64}$'
}
restore_binding() (
    [ -d .restore-pending ] && [ ! -L .restore-pending ] || fail '恢复标记无效。'
    entry=$(find .restore-pending -mindepth 1 -maxdepth 2 -print) || exit 1
    [ -n "$entry" ] || exit 0  # Fresh request or a legacy empty marker.
    digest=${entry#.restore-pending/sha256-}
    valid_digest "$digest" && [ -d "$entry" ] && [ ! -L "$entry" ] ||
        fail '恢复标记内容异常，请保留现场并核对。'
    printf '%s\n' "$digest"
)
clear_restore() {
    bound=$(restore_binding)
    [ "$bound" = "$1" ] || fail '恢复标记已变化，请核对。'
    # Retire the marker atomically. An interruption must not leave an
    # empty (unbound) pending request behind after successful publication.
    done_dir=$(mktemp -d ./.restore-done.XXXXXXXX)
    mv .restore-pending "$done_dir/pending"
    if [ -n "$bound" ]; then rmdir "$done_dir/pending/sha256-$bound"; fi
    rmdir "$done_dir/pending" "$done_dir"
}
prepare_snapshot() {
    # The operator's uid need not be the image's uid. Only change ownership
    # on a disposable copy, never on the supplied read-only snapshot.
    for f in snapshot.sqlite sha256; do
        [ -f "$restore/$f" ] && [ ! -L "$restore/$f" ] && [ -s "$restore/$f" ] ||
            fail 'snapshot.sqlite 和 sha256 必须是非空普通文件，不能是符号链接。'
    done
    [ ! -L "$restore/attachments" ] && { [ ! -e "$restore/attachments" ] || [ -d "$restore/attachments" ]; } ||
        fail '快照中的 attachments 必须是目录，不能是符号链接。'
    # Docker parses --mount as CSV. Quote the entire source= field and
    # double embedded quotes, keeping spaces inside the same shell argument.
    mount_source="source=$restore"
    case "$restore" in
        *','*|*'"'*) mount_source=$(printf '%s\n' "$mount_source" | sed 's/"/""/g; 1s/^/"/; $s/$/"/') ;;
    esac
    stage=$(docker volume create)
    [ -n "$stage" ] || fail '无法创建恢复临时卷。'
    trap 'docker volume rm "$stage" >/dev/null' EXIT
    staged_digest=$(docker run --rm --network none --read-only --user 0:0 --pull never \
        --mount "type=bind,$mount_source,target=/input,readonly" -v "$stage:/stage" "$image" sh -ec '
        cd /input
        cp -a snapshot.sqlite sha256 /stage/
        if [ -d attachments ]; then cp -a attachments /stage/; fi
        chown -hR 1000:1000 /stage
        test ! -L /stage/sha256
        test -f /stage/sha256
        test "$(stat -c %s /stage/sha256)" = 65
        cat /stage/sha256') || fail '无法暂存快照或快照摘要格式无效。'
    valid_digest "$staged_digest" || fail '快照摘要无效。'
    result=$(docker run --rm --network none --pull never -v "$stage:/snapshot:ro" "$image" \
        node apps/server/dist/maintenance.js rehearse /snapshot)
    case "$result" in *'"schema":16,'*) ;; *) fail '仅接受已核验的 Schema 16 快照，旧版须先单独演练升级。' ;; esac
}
backup() (
    ready
    check_image
    snapshot=$(compose exec -T prism node apps/server/dist/maintenance.js backup)
    case "$snapshot" in /data/instance/backups/*) ;; *) fail '未取得快照路径。' ;; esac
    compose exec -T prism node apps/server/dist/maintenance.js rehearse "$snapshot"
    expected=$(compose exec -T prism cat "$snapshot/sha256")
    [ ! -L backups ] || fail '备份目录无效。'
    mkdir -p backups
    chmod 700 backups
    restore=$(mktemp -d "$PWD/backups/.pending.XXXXXXXX")
    compose cp "prism:$snapshot/." "$restore"
    # Compose may widen permissions regardless of umask. Rehearse the
    # actual host copy, including historical attachments, before publishing.
    find "$restore" -type d -exec chmod 700 {} +
    find "$restore" -type f -exec chmod 600 {} +
    prepare_snapshot
    [ "$staged_digest" = "$expected" ] &&
        [ -f "$restore/sha256" ] && [ ! -L "$restore/sha256" ] &&
        printf '%s\n' "$expected" | cmp -s - "$restore/sha256" || fail '卷外备份与原快照不符。'
    dest="$PWD/backups/verified.${restore##*.}"
    [ ! -e "$dest" ] && [ ! -L "$dest" ] || fail '备份目录已存在。'
    mv -- "$restore" "$dest"
    printf '卷外备份 %s\n' "$dest"
)
start() {
    first=0
    if [ -e compose.yaml ] || [ -L compose.yaml ]; then
        ready
    elif has_data_volume; then
        owns_volume "$volume"
        [ -f .compose.pending ] && [ ! -L .compose.pending ] ||
            fail '已有数据卷但缺少 compose.yaml。请找回原安装配置，不会自动更改入口。'
        mv -- .compose.pending compose.yaml
    else
        first=1
    fi
    restore=''
    if [ "${1:-}" = --restore ]; then
        if [ ! -d .restore-pending ]; then
            [ "$first" = 1 ] || fail '已有数据卷，拒绝覆盖。恢复已完成时请去掉 --restore 重试启动。'
            mkdir .restore-pending
        fi
        [ ! -L .restore-pending ] || fail '恢复标记无效。'
        [ "$#" -ge 2 ] || fail '请提供快照的绝对路径。'
        restore=$2
        shift 2
        # A trailing slash makes a symlink look like its target to test -L.
        while [ "$restore" != / ] && [ "${restore%/}" != "$restore" ]; do restore=${restore%/}; done
        case "$restore" in
            */.|*/..) fail '快照目录路径无效。' ;;
            /*) ;;
            *) fail '请提供快照的绝对路径。' ;;
        esac
        [ -d "$restore" ] && [ "$(realpath -e "$restore" 2>/dev/null)" = "$restore" ] ||
            fail '请使用快照目录的规范绝对路径，任何一级都不能是符号链接。'
    elif [ -e .restore-pending ] || [ -L .restore-pending ]; then
        fail '上次恢复未完成。请再次指定 --restore 和完整参数。确认放弃且未创建卷时可用 cancel-restore。'
    fi
    check_image
    if [ -n "$restore" ]; then
        bound=$(restore_binding)
        prepare_snapshot
        # A legacy empty marker can survive publication. Consult the
        # receipt on the read-only volume before pinning a retry, and
        # repeat the same check in the actual restore container.
        receipt_check='
            receipt=.prism-restore-sha256
            published=no
            if [ -e /data/instance ] || [ -L /data/instance ]; then
                test ! -L /data/instance
                test ! -L "/data/instance/$receipt"
                test -f "/data/instance/$receipt"
                test "$(stat -c %s "/data/instance/$receipt")" -le 65
                test "$(cat "/data/instance/$receipt")" = "$(cat /snapshot/sha256)"
                published=yes
            fi'
        # The rehearsal validated this exact staged SQLite digest, including
        # its historical attachment references. Never re-read the host copy.
        if [ -z "$bound" ]; then
            if [ "$first" = 0 ]; then
                docker run --rm --network none --read-only --pull never -v "$volume:/data:ro" \
                    -v "$stage:/snapshot:ro" "$image" sh -ec "$receipt_check" ||
                    fail '无法核对已有恢复记录，请使用原快照重试。'
            fi
            mkdir ".restore-pending/sha256-$staged_digest"
        elif [ "$bound" != "$staged_digest" ]; then
            fail '快照与上次演练成功的快照不同，请提供原快照或其完整副本。'
        fi
    fi
    if [ ! -f compose.yaml ] || [ "$#" -gt 0 ]; then configure "$@"; fi
    ready
    verify_certs "$(setting certs)"
    case "$(setting mode)" in
        https) owns_volume "$gateway"; owns_volume "${project}_caddy-data" ;;
        proxy) owns_volume "$gateway" ;;
        local) ;;
        *) fail '无法读取部署模式。' ;;
    esac
    if [ -n "$restore" ]; then
        # Publish by same-volume rename only after verification. If the
        # operator lost the CLI after publication, the receipt lets the
        # same restore finish without writing to an existing library.
        compose run --rm --no-deps -T -v "$stage:/snapshot:ro" prism sh -ec "$receipt_check"'
            umask 077
            if [ "$published" = yes ]; then exec node apps/server/dist/maintenance.js check; fi
            work=$(mktemp -d /data/.restore.XXXXXXXX)
            node apps/server/dist/maintenance.js restore /snapshot "$work/instance"
            cp /snapshot/sha256 "$work/instance/$receipt"
            mv -Tn "$work/instance" /data/instance
            rmdir "$work"'
        clear_restore "$staged_digest"
        docker volume rm "$stage" >/dev/null
        trap - EXIT
    fi
    compose up -d --wait --wait-timeout 150
    printf '安装目录 %s\n' "$PWD"
    if [ "$(setting mode)" = proxy ]; then
        printf '请在宿主机接入 HTTPS 代理，运行 sh prism.sh proxy-config nginx 或 sh prism.sh proxy-config caddy。\n'
        if [ -t 1 ] && [ -t 2 ]; then
            printf '%s\n' '导出文件含代理凭据，请私下配置。重载代理并运行 sh prism.sh doctor。' \
                "检查通过后，用浏览器打开 $(setting origin)。已有所有者请用原账号登录。" \
                '尚未创建所有者时，在安装目录的私有终端运行 sh prism.sh setup，将一次性码填入 Web。'
        else
            printf '接入后运行 sh prism.sh doctor，首次使用再执行 sh prism.sh setup。\n'
        fi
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
                printf '首次设置码仅限本人使用，10 分钟内有效。在 Web 填入“一次性码”，设置用户名和密码，点“创建账户并登录”。\n'
                setup
            else printf '请在安装目录的私有终端运行 sh prism.sh setup 获取设置码。\n'; fi ;;
        *'"state":"anonymous"'*) printf '请使用现有所有者账号登录。\n' ;;
        *) fail '无法核对会话状态。' ;;
    esac
}
action=${1:-help}
if [ "$#" -gt 0 ]; then shift; fi
case "$action" in
    up|cancel-restore|archive-pending|reconfigure|proxy-config|doctor|status|setup|recover|check|backup|stop|down) local_engine ;;
esac
case "$action" in
    up|reconfigure) deployment_tools cat cmp curl find grep mkdir mktemp mv od realpath rm rmdir sed sleep stat tr ;;
    backup) deployment_tools cat chmod cmp find grep mkdir mktemp mv sed ;;
    proxy-config) deployment_tools cat chmod grep mkdir mktemp mv rm sed ;;
esac
first=0
owner=$(printf '%s\n%s\n' "$(id -u)" "$PWD" | sha256sum | cut -d' ' -f1)
[ "${#owner}" = 64 ] || fail '无法标记部署卷。'
[ ! -L .prism-operation.lock ] && { [ ! -e .prism-operation.lock ] || [ -f .prism-operation.lock ]; } ||
    fail '部署锁路径无效。'
exec 8>>.prism-operation.lock
flock -n 8 || fail '另一个部署操作正在运行。'
case "$action" in
    up) start "$@" ;;
    archive-pending)
        [ "$#" = 0 ] || fail 'archive-pending 不接受参数。'
        if has_data_volume || [ -e compose.yaml ] || [ -L compose.yaml ]; then
            fail '已有卷或配置，不能归档待提交配置。请按原配置继续。'
        fi
        [ -f .compose.pending ] && [ ! -L .compose.pending ] || fail '没有可归档的待提交配置。'
        saved=$(mktemp -d ./.pending-saved.XXXXXXXX)
        mv -- .compose.pending "$saved/compose.yaml"
        printf '原配置已保存在 %s/compose.yaml。请重新选择完整部署配置，恢复未完成时仍须使用原快照。\n' "$saved" ;;
    cancel-restore)
        if has_data_volume || [ -e compose.yaml ]; then
            fail '已有卷或配置，不能取消恢复。请核对快照后重试。'
        fi
        [ -d .restore-pending ] || fail '没有可取消的恢复。'
        pending_digest=$(restore_binding)
        clear_restore "$pending_digest"
        printf '已取消首次恢复请求，保留原快照。\n' ;;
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
        printf '已更新配置，请执行 sh prism.sh up。宿主机反代须重新导出并重载配置，已停用的站点须从代理移除。\n' ;;
    proxy-config) ready; check_image; export_proxy "$@" ;;
    doctor) doctor ;;
    status) ready; compose ps ;;
    setup) ready; setup ;;
    recover) ready; compose exec -T prism node apps/server/dist/owner.js recover ;;
    check) ready; compose exec -T prism node apps/server/dist/maintenance.js check ;;
    backup) backup ;;
    stop) ready; compose stop ;;
    down) ready; compose down ;;
    *) printf '%s\n' 'sh prism.sh up [--restore SNAPSHOT] [--https DOMAIN | --proxy DOMAIN] [--mcp] [--port PORT] [--cert-dir DIR] [--bind IP] [--upstream PORT] [--oauth-client ID URI]' \
        'sh prism.sh status|doctor|setup|recover|check|backup|stop|down|reconfigure|proxy-config|cancel-restore|archive-pending' >&2; exit 2 ;;
esac
