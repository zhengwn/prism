#!/bin/sh
# Linux Docker release template. Fill both platform digests before publishing.
set -eu
umask 077
unset CDPATH ENV BASH_ENV TAR_OPTIONS

fail() {
    printf 'Prism: %s\n' "$*" >&2
    exit 1
}

# Published v0.9.1 CONTENTS.sha256 digests (amd64, arm64). These pins
# identify a previous kit for diagnostics only, never for deployment.
previous_build() {
    case "$1" in
        1607419b426a2689c28055ed3767c620c9f7055257d222dd17c08bd9dc3fe4b3|\
        24313ba7c4c25ec80553e4146fdaa2093d76f717bf0a80ef09fd06a63c22bfbf) echo 52e34ad ;;
        ec4020e907dde89e4746bd1dc815477ea5f7494ca2c84a147673d825264e4106|\
        de8621af91c86fe2710fa971d723fb5a2bffc97e5520f8db49227f8a12d8bc45) echo 62fa070 ;;
        dbc3e4c368e3175d77dffaa435fb0dbd28236a819cfaf22b177548cfdca34641|\
        caa15a348afe5220517b3e6d6a6c94953bf70031410c084fa5d68a6c86df2663) echo 5301148 ;;
        1261fe8e3dd6098fe5eef9d6dd981e6104eeea670b610e79eb21037f2c27fa87|\
        e12b2949b794dd763d281ef773fe498e68b71d0c2be4446e8ff6434a2b8760e4) echo bec1a73 ;;
        ad2261c1a85e8dac01de6009eb03ad87ad77e593a9cc4053b5a3c56116b4eb28|\
        d986e5aa63a9b0d50b15fa93ede1a1cc759fdc8a885df15027a52ec0a93f7a65) echo 4615e11 ;;
        6abdb80026fba05df04cef20d1de2132fed37f45ca5119d2fac21b7ed3fd96d0|\
        28e81a03df7a5b1ce64c6f3e7150d441172e51a1d52007330469ca775a845306) echo cd8768b ;;
        1be746e530dfb381034f628d138fab2602be2951831c19ca0e17a7f8caac2fde|\
        1ab24dbd3c13d09bd85e5395a7146d224fc2546b8982bf58c6c8c9baa58ee6af) echo 494c004 ;;
        6716f7b2ab1c19688d8ac405e1ab71b7ad34c3d12dcf0e972d16e8df408a67dd|\
        0ff3f18b010df3b70ff36c7f14fa646786905645da0d7574212d56cb32ebfd45) echo ac4b7cd ;;
        c05de0fe057f6a550876382061cb73471ccdeb6e0a0ab5b86dffcba5eacbca15|\
        3b722b8161d3ba12655ff50f1ee5ae4f7ed8527284270a871a39698c0aff7500) echo 74a5e3e ;;
        a7af423cd31b8de2f4395fccb47e3591d1dccbb5cc2bfabdbc0ac2bd2c335823|\
        2bde3b874bccdd1b353e7a7c450c9fc37cb50fd099e3af6134272d041a3cfa32) echo ed355d0 ;;
        0724fbb974475eccd423ce72a474a270f815bc24a4cc337595442c25ab1db98b|\
        bf7c0fffbac8735ccf868de805afed6037c28701da4ae0fc44c96c40ce04ba63) echo 57dccc4 ;;
        410639b4135dd1f953a5c03697f32d5b5bdec834838db8041c4c71cc70937b8f|\
        065ed9eebf7da725edb42ba0573ee9d8ae5e810cf4b7ba6d06a715c375e932e0) echo c257afa ;;
        407b3961234c9d32b2fa57c6c7240bc71f82f34cf77bdb5c64ed3b76c2d029f9|\
        a11ec9caeb36b230fe3c4ee8cafd0244f0a26da99dc179022ad2a6e6c1023139) echo 808cf0b ;;
    esac
}

# Print a complete shell block. The path is read by the user's shell as
# data after pasting, so quotes and backslashes remain part of the name.
restore_example() {
    say '整段复制运行，看到提示后再原样粘贴原快照目录的绝对路径，不要另加引号或转义。' \
        '(' \
        '  printf "原快照目录的绝对路径 > "' \
        '  IFS= read -r snapshot && [ -n "$snapshot" ] &&' \
        '    cd "$HOME/prism-v0.9.1" &&'
    printf '    sh prism.sh up --restore "$snapshot"%s\n' "$1"
    say ')'
}

previous_steps() {
    say "Prism: 原目录是 $tag 的构建 $1，安装包校验通过。此安装器不会升级或启动旧构建，请保留原目录和卷。"
    if [ -L .restore-pending ] || { [ -e .restore-pending ] && [ ! -d .restore-pending ]; }; then
        say '恢复标记异常。请保留原目录和快照，核对备份后再处理。'
    elif [ -d .restore-pending ]; then
        say '恢复尚未完成。请用原安装账号，保留恢复标记和原快照。' \
            "只有已核验且与构建 $1 配套的 install.sh 才能继续向导。" \
            '未保留配套向导时，直接用原目录的 prism.sh。'
        if regular_file compose.yaml && [ ! -e .compose.pending ] && [ ! -L .compose.pending ]; then
            say '核对已保存的配置后，按原配置继续恢复。'
            restore_example ''
        elif [ ! -e compose.yaml ] && [ ! -L compose.yaml ] && [ ! -L .compose.pending ] &&
            { [ ! -e .compose.pending ] || regular_file .compose.pending; }; then
            say '请先核对 .compose.pending（如有）和原部署记录，无法确认时请停止。'
            case "$1" in
                494c004|cd8768b|4615e11|bec1a73|5301148|62fa070|52e34ad)
                    if [ -f .compose.pending ]; then
                        say '待提交配置仍在，请按上次的完整部署参数重试。'
                    else
                        say '若已归档待提交配置，请对照归档副本填写新的完整部署参数。未归档时沿用原设置。'
                    fi ;;
                *) say '此构建可能覆盖待提交配置，请按上次的完整部署参数重试。' ;;
            esac
            say '自备证书请核对 ports 的监听地址。原来仅本机演练时必须保留 --bind 127.0.0.1，省略会监听所有 IPv4 接口。' \
                '宿主机反代请保留 --upstream 原上游端口，对照 PRISM_SERVER_PORT 核对。' \
                '先将命令中的“完整部署参数”替换为实际选项，包括域名、端口、证书、MCP 和 OAuth 设置。' \
                '不要传入 --interactive、--non-interactive 或重复填写 --restore。' \
                '仅在原来使用默认本机 Web 时省略部署参数。'
            restore_example ' 完整部署参数'
        else
            say '配置文件状态异常。请先核对原配置和数据卷，勿删除恢复标记。'
        fi
    elif [ -e .compose.pending ] || [ -L .compose.pending ] || ! regular_file compose.yaml; then
        say '未找到完整的部署配置。请按原目录 README.md 核对安装进度，若已有数据卷请先找回原配置。'
    else
        say '请用原安装账号查看服务状态：' \
            '  cd "$HOME/prism-v0.9.1" && sh prism.sh status' \
            '若服务正在运行，在该目录执行 sh prism.sh doctor 检查入口。' \
            '若服务已停止，确认原配置、数据卷和访问范围无误后，可用 sh prism.sh up 启动。'
    fi
    exit 1
}

verify_files() (
    [ -d "$1" ] && [ ! -L "$1" ] || fail '安装包目录缺失或为符号链接。'
    cd -P "$1" || fail '无法进入安装包目录。'
    for file in CONTENTS.sha256 README.md REVISION architecture image.id image.tar.gz prism.sh configure.mjs; do
        [ -f "$file" ] && [ ! -L "$file" ] && [ "$(stat -c %h "$file")" = 1 ] ||
            fail "安装包缺少独立的普通文件：$file"
    done
    actual=$(sha256sum < CONTENTS.sha256) || fail '无法校验安装包文件清单。'
    actual=${actual%% *}
    previous=''
    if [ "$actual" != "$manifest" ]; then
        if [ "$PWD" = "$target" ] && [ "$tag" = v0.9.1 ]; then previous=$(previous_build "$actual"); fi
        [ -n "$previous" ] ||
            fail '文件清单与当前版本或架构不一致。请保留原目录和卷，找回可信的原始安装包核对文件，勿执行目录中的脚本。'
    fi
    sha256sum -c --strict --status CONTENTS.sha256 || fail '文件校验失败，未执行启动脚本。'
    [ "$(cat architecture)" = "$arch" ] || fail '安装包架构不匹配。'
    if [ -n "$previous" ]; then previous_steps "$previous" >&2; fi
)

# With curl | sh, stdin contains the script. Read answers from the
# controlling terminal. Only display a code if both outputs are terminals.
say() { printf '%s\n' "$@"; }
ask() {
    printf '%s ' "$1"
    IFS= read -r answer <&7 || fail '终端输入已结束，向导已停止。'
    case "$answer" in
        q|Q) say '已退出向导。'; exit 0 ;;
        '') answer=${2:-} ;;
    esac
}
confirm() {
    while :; do
        ask "$1 [y/N]" n
        case "$answer" in
            y|Y|yes|YES|是) choice=yes; return ;;
            n|N|no|NO|否) choice=no; return ;;
        esac
        say '请输入 y 或 n。'
    done
}
number() {
    while :; do
        ask "$1 [$2]" "$2"
        case "$answer" in ''|0*|*[!0-9]*|??????*) ;; *)
            if [ "$answer" -ge "$3" ] && [ "$answer" -le "$4" ]; then return; fi ;;
        esac
        say "请输入 $3 至 $4 之间的整数。"
    done
}
# Only browser-facing listeners are subject to Fetch port blocking.
# https://fetch.spec.whatwg.org/#port-blocking
web_port() {
    while :; do
        number "$1" "$2" 1 65535
        case "$answer" in
            1|7|9|11|13|15|17|19|20|21|22|23|25|37|42|43|53|69|77|79|87|95|101|102|103|104|109|110|111|113|\
            115|117|119|123|135|137|139|143|161|179|389|427|465|512|513|514|515|526|530|531|532|540|548|554|\
            556|563|587|601|636|989|990|993|995|1719|1720|1723|\
            2049|3659|4045|4190|5060|5061|6000|6566|6665|6666|6667|6668|6669|6679|6697|10080)
                say "浏览器会阻止访问端口 ${answer}，请选择其他 Web 端口。" ;;
            *) return ;;
        esac
    done
}
domain_name() {
    while :; do
        ask '请输入域名（如 prism.example.com）'
        domain=$(printf '%s' "${answer%/}" | LC_ALL=C tr 'A-Z' 'a-z')
        domain=${domain#https://}
        if [ "${#domain}" -le 253 ] && printf '%s\n' "$domain" | LC_ALL=C grep -Eq \
            '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'; then return; fi
        say '请填写独立域名，不含端口、路径或通配符。'
    done
}
directory_input() {
    ask "$1"
    # Shell completion often appends a slash. Strip it before lstat so a
    # final symlink cannot be mistaken for its target directory.
    while [ "$answer" != / ] && [ "${answer%/}" != "$answer" ]; do answer=${answer%/}; done
}
regular_file() { [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]; }
cert_directory() {
    say '请使用含 fullchain.pem 和 privkey.pem 的独立目录，无需粘贴私钥。'
    while :; do
        directory_input '证书目录的绝对路径'
        certs=$answer
        case "$certs" in /|*[!a-zA-Z0-9_./-]*) ;; /*)
            if [ "$(realpath -e "$certs" 2>/dev/null)" = "$certs" ] &&
                regular_file "$certs/fullchain.pem" && regular_file "$certs/privkey.pem"; then
                case "$(stat -c %a "$certs/privkey.pem")" in
                    400|600) return ;;
                    *) say '私钥权限应为 0400 或 0600。'; continue ;;
                esac
            fi ;;
        esac
        say '请核对绝对路径与证书文件。目录不能含空格或符号链接。'
    done
}
snapshot_directory() {
    while :; do
        directory_input '快照目录的绝对路径（包含 snapshot.sqlite 和 sha256）'
        case "$answer" in */.|*/..) ;; /*)
            if [ -d "$answer" ] && [ "$(realpath -e "$answer" 2>/dev/null)" = "$answer" ] &&
                regular_file "$answer/snapshot.sqlite" && regular_file "$answer/sha256" &&
                [ ! -L "$answer/attachments" ] &&
                { [ ! -e "$answer/attachments" ] || [ -d "$answer/attachments" ]; }; then
                snapshot=$answer
                return
            fi ;;
        esac
        say '请检查快照目录和文件类型。请使用规范的绝对路径，任何一级都不能是符号链接。不会自动改为新建空库。'
    done
}
oauth_client() {
    say '只需客户端 ID 和回调地址。请勿输入密钥、密码或验证码。'
    while :; do
        ask 'OAuth 客户端 ID'
        case "$answer" in
          constructor|__proto__|toString|toLocaleString|valueOf|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|\
          __defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)
            say '该 ID 为保留名称，请换一个。'; continue ;;
          ''|*[!a-zA-Z0-9_-]*) ;; *)
            if [ "${#answer}" -le 100 ]; then
                case " $clients " in *" $answer "*) ;; *) client=$answer; break ;; esac
            fi ;;
        esac
        say '客户端 ID 需唯一，限 1 至 100 个英文字母、数字、下划线或短横线。'
    done
    while :; do
        ask '完整回调地址（如 https://client.example.com/callback）'
        if [ "${#answer}" -le 1024 ] && printf '%s\n' "$answer" | LC_ALL=C grep -Eq \
            '^(https://[a-z0-9.-]+(:[1-9][0-9]{0,4})?|http://127\.0\.0\.1:[1-9][0-9]{0,4})/[^[:space:][:cntrl:]?#]*$'; then
            authority=${answer#*://}
            path=/${authority#*/}
            authority=${authority%%/*}
            case "$authority" in
                *:*) port=${authority##*:}
                    if [ "$port" -gt 65535 ]; then say '回调端口不能超过 65535。'; continue; fi ;;
            esac
            case "${answer%%://*}://$authority" in
                https://*:443|http://127.0.0.1:80)
                    say 'HTTPS 回调请省略默认端口 443。本机 HTTP 回调请使用非默认端口。'
                    continue ;;
            esac
            # The server requires URL.href to be identical to the registered
            # string. Don't silently translate a path supplied by the client.
            if printf '%s\n' "$path" | LC_ALL=C grep -Eq \
                '[^!-~]|[\\<>"{}^`]|/(%2[eE]|[.]){1,2}(/|$)'; then
                say '请填写客户端提供的规范回调地址，非 ASCII 路径需先做 URL 编码，不能含反斜杠或点路径段。'
                continue
            fi
            case "$path" in
                /api|/api/*|/auth|/auth/*)
                    if [ "${authority%%:*}" = "$domain" ] || [ "${answer#http://}" != "$answer" ]; then
                        say '回调与 Prism 路由冲突，请使用客户端提供的其他回调路径。'
                        continue
                    fi ;;
            esac
            callback=$answer
            return
        fi
        say '请使用完整的 HTTPS 或 127.0.0.1 回调地址，不能有查询串或片段。'
    done
}

# The first menu must work without opening saved files or taking a lock.
# Use the same metadata snapshot to choose the menu and validate its answer.
menu_state() (
    case "$target" in /*) ;; *) exit 1 ;; esac
    if [ -L "$target" ]; then echo saved:link; exit 0; fi
    if [ ! -e "$target" ]; then echo absent; exit 0; fi
    stat -c '%d:%i' "$target" || exit 1
    retry=0
    for name in compose.yaml .compose.pending .restore-pending; do
        if [ -e "$target/$name" ] || [ -L "$target/$name" ]; then
            metadata=$(stat -c '%d:%i:%s:%Y:%Z' "$target/$name") || exit 1
            # Keep fractional timestamps when available. A file server's
            # clock may lag behind the host even on a high-resolution volume.
            detail=$(LC_ALL=C TZ=UTC0 stat -c '%y:%z' "$target/$name" 2>/dev/null) || detail=''
            if [ "$#" -gt 0 ] && ! [ "${metadata##*:}" -lt "$1" ]; then retry=2; fi
            if [ "${2:-}" = initial ] && ! printf '%s\n' "$detail" | grep -Eq '\.[0-9]*[1-9]'; then
                retry=2
            fi
            printf 'saved:%s %s %s\n' "$name" "$metadata" "$detail"
        fi
    done
    exit "$retry"
)
# Keep the most recent sample in the parent shell. Equal seconds are valid.
sample_menu_clock() {
    now=$(date +%s 2>/dev/null) || return 1
    case "$now" in ''|*[!0-9]*) return 1 ;; esac
    [ -z "$menu_second" ] || [ "$now" -ge "$menu_second" ] || return 2
    menu_second=$now
}
check_menu_clock() {
    sample_menu_clock && return 0
    if [ "$?" -eq 2 ]; then fail '检测到主机时钟回拨，请核对时间后重跑向导。'; fi
    fail '向导需要支持 date +%s 的工具。请使用 GNU coreutils。'
}
capture_menu() {
    # Require a stable sample across a real second for coarse or recent
    # timestamps. Never read configuration contents to display the menu.
    menu_second=''
    sample_menu_clock || return 1
    initial_menu=$(menu_state "$menu_second" initial) && return 0
    [ "$?" = 2 ] || return 1
    sleep 1 || return 1
    sample_menu_clock || return 1
    current=$(menu_state "$menu_second") || return 1
    [ "$current" = "$initial_menu" ]
}
menu_unchanged() {
    check_menu_clock
    current=$(menu_state) || fail '无法核对安装目录，请检查权限后重跑向导。'
    [ "$current" = "$initial_menu" ] || fail '配置或恢复状态已变化，请重新运行向导核对。'
}

# The bundled manager has its own lock. A separate terminal can complete
# a reconfigure or restoration while the operator is reading a prompt.
deployment_state() (
    [ ! -L "$target" ] || fail '安装目录不能是符号链接。'
    for name in compose.yaml .compose.pending; do
        if [ -e "$target/$name" ] || [ -L "$target/$name" ]; then
            regular_file "$target/$name" || fail '部署配置文件无效。'
            printf '%s ' "$name"
            sha256sum < "$target/$name" || exit 1
        fi
    done
    marker=$target/.restore-pending
    if [ -e "$marker" ] || [ -L "$marker" ]; then
        [ -d "$marker" ] && [ ! -L "$marker" ] || fail '恢复标记无效。'
        printf 'pending\n'
        # An empty legacy marker can become bound while the prompt is open.
        find "$marker" -mindepth 1 -maxdepth 2 -print || exit 1
    fi
    printf 'end\n'
)
unchanged() {
    current=$(deployment_state) || fail '无法核对部署状态，请重跑向导。'
    [ "$current" = "$reviewed" ] || fail '配置或恢复状态已变化，请重新运行向导核对。'
}

# Only check a socket this installation will bind. Never probe the
# network or reject the public port owned by an existing host proxy.
available() {
    command -v ss >/dev/null 2>&1 || return 0
    sockets=$(ss -H -ltn4 "sport = :$2" 2>/dev/null) || return 0
    if printf '%s\n' "$sockets" | awk -v ip="$1" -v port="$2" '
        $1 == "LISTEN" && (ip == "0.0.0.0" || $4 == ip ":" port ||
            $4 == "0.0.0.0:" port || $4 == "*:" port) { used = 1 }
        END { exit !used }'; then
        say "本机 TCP 端口 $2 已被占用。请换端口或选择已有反向代理，旧服务未停止。"
        return 1
    fi
}
ports_available() {
    case "$entry" in
        1) available 127.0.0.1 "${origin##*:}" ;;
        2) available 0.0.0.0 80 && available 0.0.0.0 443 ;;
        3) available "$bind" "$public_port" ;;
        4) available 127.0.0.1 "$upstream" ;;
    esac
}

# Offer a read-only check before opening the install lock, verifying an old
# bundle or reading saved settings. A normal first install needs no extra prompt.
choose_entry() {
    say '' '选择部署方式' \
        '   1) 本机 Web       仅在这台服务器访问' \
        '   2) 自动 HTTPS     独立域名，由 Caddy 申请和续期证书' \
        '   3) 自备证书       由 Caddy 加载本机证书' \
        '   4) 已有反向代理   由宿主机 Nginx 或 Caddy 提供 HTTPS' \
        '   5) 仅检查环境并退出'
    number '部署方式' 1 1 5
    if [ "$answer" = 5 ]; then check_only; fi
    entry=$answer
}

start_menu() {
    say '' "Prism  ·  Linux Docker 安装向导  ·  $tag" \
        '回车采用方括号中的默认值，输入 q 退出。请使用未录屏的私有终端。'
    entry=''
    until capture_menu 2>/dev/null; do
        say '' '暂时无法确认首屏状态。请等其他部署结束，核对主机时钟和目录权限。' \
            '   r) 重新检查安装目录' \
            '   5) 仅检查环境并退出' \
            '   q) 退出向导'
        while :; do
            ask '选择操作 [r]' r
            case "$answer" in
                r|R) break ;;
                5) check_only ;;
                *) say '请输入 r、5 或 q。' ;;
            esac
        done
    done
    case "$initial_menu" in
        *saved:*) say '' '检测到已有安装或未完成的操作' ;;
        *) choose_entry; return ;;
    esac
    say '   1) 核对已有配置或恢复进度' \
        '   5) 仅检查环境并退出'
    while :; do
        ask '选择操作 [1]' 1
        case "$answer" in
            1) return ;;
            5) check_only ;;
            *) say '请输入 1 或 5。' ;;
        esac
    done
}

# Build the exact argv to hand off to the verified kit. No shell evaluation
# or temporary answers file, even for snapshots whose names contain spaces.
wizard() {
    say "环境检查通过  $platform  ·  安装目录 $target"
    reviewed=$(deployment_state)
    config=$target/compose.yaml
    existing=no
    approved_config=''
    if [ ! -e "$config" ] && [ -f "$target/.compose.pending" ]; then
        volumes=$(docker volume ls --format '{{.Name}}') || fail '无法核对 Docker 数据卷，请稍后重试。'
        if printf '%s\n' "$volumes" | grep -Fxq "${project}_verification-data"; then
            config=$target/.compose.pending
        else
            [ "$?" -eq 1 ] || fail '无法核对 Docker 数据卷，请检查 grep 是否支持 -Fxq 后重试。'
            say '数据卷尚未创建。请按 .compose.pending 中的原选项重填，保留监听地址和代理上游端口。' \
                '如需更换端口等设置，请先退出向导，在安装目录执行 sh prism.sh archive-pending 保存原配置。'
        fi
    fi
    if [ -e "$config" ] || [ -L "$config" ]; then
        [ -f "$config" ] && [ ! -L "$config" ] || fail '已有配置文件无效。'
        existing=yes
        approved_config=$(sha256sum < "$config")
    fi
    pending=no
    if [ -d "$target/.restore-pending" ]; then pending=yes; fi
    menu_unchanged
    retry_snapshot=''
    while :; do
        set --
        snapshot='' certs='' proxy='' clients='' scope='' domain=''
        if [ "$existing" = yes ]; then
            say '' '检测到已有配置，将沿用原入口和数据卷。' \
                '需更改入口时请退出向导，先备份，再依次使用 prism.sh 的 down、reconfigure 和 up。'
            mode=$(setting mode)
            origin=$(setting origin)
            case "$(setting mcp)" in true) agents=2 ;; false) agents=1 ;; *) fail '无法读取已保存的 MCP 配置。' ;; esac
            if [ "$(setting oauth)" = true ]; then agents=3; fi
            case "$mode" in
                local) scope='仅本机访问' ;;
                https) scope='沿用已保存的 Caddy HTTPS 配置' ;;
                proxy) scope='沿用宿主机反向代理' ;;
                *) fail '无法识别已有部署方式。' ;;
            esac
        else
            if [ -z "$entry" ]; then choose_entry; fi
            agents=1
            if [ "$entry" = 1 ]; then
                mode=local
                web_port '本机 Web 端口' 18788
                origin=http://127.0.0.1:$answer
                scope='仅服务器本机访问，不开放远程端口'
                set -- --port "$answer"
            else
                if [ "$entry" = 2 ]; then
                    say '请先配置 DNS，并确认本机 TCP 80、443 空闲且可从外网访问。'
                fi
                domain_name
                public_port=443
                mode=https
                case "$entry" in
                    2)
                        scope='开放 IPv4 TCP 80、443，拉取 Caddy 并向公共 CA 申请证书'
                        set -- --https "$domain" ;;
                    3)
                        cert_directory
                        web_port 'HTTPS 端口' 443
                        public_port=$answer
                        confirm '仅绑定本机回环地址进行演练？'
                        if [ "$choice" = yes ]; then bind=127.0.0.1; else bind=0.0.0.0; fi
                        scope="自备证书 ${certs}，监听 $bind:$public_port"
                        set -- --https "$domain" --port "$public_port" --cert-dir "$certs" --bind "$bind" ;;
                    4)
                        mode=proxy
                        web_port '宿主机 HTTPS 端口' 443
                        public_port=$answer
                        default_upstream=18789
                        if [ "$public_port" = 18789 ]; then default_upstream=18790; fi
                        while :; do
                            number 'Prism 回环上游端口' "$default_upstream" 1024 65535
                            [ "$public_port" != "$answer" ] && break
                            say '上游端口不能与 HTTPS 端口相同。'
                        done
                        upstream=$answer
                        number '宿主机代理  1) Nginx  2) Caddy' 1 1 2
                        if [ "$answer" = 1 ]; then proxy=nginx; else proxy=caddy; fi
                        scope="$proxy 转发至 127.0.0.1:${upstream}，需手动接入私有配置"
                        set -- --proxy "$domain" --port "$public_port" --upstream "$upstream" ;;
                esac
                origin=https://$domain
                if [ "$public_port" != 443 ]; then origin=$origin:$public_port; fi
                say '' 'Agent 接入' \
                    '   1) 关闭 MCP，仅使用 Web' \
                    '   2) 开启 MCP，云端 Agent 自动发现和注册，你在浏览器授权（兼容 API Key）' \
                    '   3) 开启上述功能，并额外预登记需要固定 ID 和回调地址的 OAuth 客户端'
                number '接入方式' 1 1 3
                agents=$answer
                if [ "$agents" != 1 ]; then set -- "$@" --mcp; fi
                if [ "$agents" = 3 ]; then
                    count=0
                    while [ "$count" -lt 16 ]; do
                        oauth_client
                        set -- "$@" --oauth-client "$client" "$callback"
                        clients="$clients $client"
                        count=$((count + 1))
                        [ "$count" -lt 16 ] || break
                        confirm '继续添加 OAuth 客户端？'
                        [ "$choice" = yes ] || break
                    done
                fi
            fi
        fi
        if [ -n "$retry_snapshot" ]; then
            snapshot=$retry_snapshot
            say '已保留上次选择的恢复快照。若要更换，请在核对时输入 r。'
        elif [ "$pending" = yes ]; then
            say '' '上次恢复尚未完成。请提供原快照继续恢复。'
            snapshot_directory
        elif [ "$existing" = no ]; then
            say '' '数据来源  ·  新卷不会自动继承旧版资料。需要迁移请先备份并停止旧实例。'
            confirm '从 Schema 16 备份恢复？'
            if [ "$choice" = yes ]; then snapshot_directory; fi
        fi
        if [ -n "$snapshot" ]; then
            set -- --restore "$snapshot" "$@"
            data="恢复 ${snapshot}，保留历史和所有者密码，恢复副本中的旧会话和授权失效"
        elif [ "$existing" = yes ]; then data='复用现有数据卷'
        else data='创建独立新库'; fi
        say '' '请核对本次配置' "  Web    $origin" "  网络   $scope" "  数据   $data"
        case "$agents" in
            1) say '  MCP    关闭' ;;
            2) say "  MCP    $origin/mcp  ·  自动注册、浏览器授权与 API Key" ;;
            3) say "  MCP    $origin/mcp  ·  自动注册、浏览器授权与 API Key，另有预登记客户端$clients" ;;
        esac
        if [ "$existing" = yes ] && [ "$pending" = no ]; then
            confirm '按原配置继续？'
            if [ "$choice" = no ]; then say '已取消，保留现有配置。'; return; fi
            deploy
            return
        fi
        if [ "$pending" = yes ]; then action='继续恢复'; else action='开始安装'; fi
        while :; do
            ask "${action}？[y/N]  r 重新填写" n
            case "$answer" in
                y|Y|yes|YES|是)
                    unchanged
                    if [ "$existing" = no ] && ! ports_available; then
                        retry_snapshot=$snapshot
                        entry=''
                        break
                    fi
                    deploy "$@"
                    return ;;
                r|R) retry_snapshot=''; entry=''; break ;;
                n|N|no|NO|否) say '已取消，未启动服务。'; exit 0 ;;
                *) say '输入 y 确认，r 返回，或回车取消。' ;;
            esac
        done
    done
}

setting() { sed -n 's/^    "'"$1"'": "\([^"]*\)".*/\1/p' "$config"; }

# Reuse the pinned kit's health, gateway, and owner commands. In the
# wizard we suppress up's automatic TTY code, then let setup write once
# directly to the controlling terminal after the selected route is ready.
kit() {
    if [ "$invocation" = wizard ]; then unchanged; fi
    if [ "$1" = setup ]; then
        sh ./prism.sh setup </dev/null 7<&- 9>&- 2>/dev/null
    else
        sh ./prism.sh "$@" </dev/null 7<&- 9>&-
    fi
}

proxy_ready() {
    if [ -z "$proxy" ]; then
        if kit doctor >/dev/null 2>&1; then return; fi
        say '已有反代尚未通过检查。可重新导出私有配置，原导出文件会被替换。'
        number '1) 导出 Nginx  2) 导出 Caddy  3) 暂不导出' 3 1 3
        case "$answer" in 1) proxy=nginx ;; 2) proxy=caddy ;; esac
    fi
    if [ -n "$proxy" ]; then
        kit proxy-config "$proxy"
        if [ "$proxy" = nginx ]; then
            say '请在另一个终端将该文件 include 到域名的 HTTPS server 块，检查 nginx -t 后重载。'
        else
            say '请在另一个终端将该站点 import 到宿主机 Caddyfile，校验后重载。'
        fi
    fi
    say '上游已启动。HTTPS 入口核验通过后才能显示设置码。'
    confirm '代理配置已重载，现在检查？'
    if [ "$choice" = no ]; then
        say '完成重载后重新运行向导，按原配置继续。当前未生成设置码。'
        exit 0
    fi
    kit doctor >/dev/null || fail '代理入口检查失败，未生成设置码。请修正后重跑向导。'
}
owner_state() {
    set -- --noproxy '*' --connect-timeout 3 --max-time 8
    case "$origin" in
        https://*)
            host=${origin#https://}
            set -- "$@" --resolve "${host%%:*}:$(setting publicPort):127.0.0.1"
            certs=$(setting certs)
            if [ -n "$certs" ] && [ -f "$certs/ca.crt" ]; then set -- "$@" --cacert "$certs/ca.crt"; fi ;;
        http://127.0.0.1:*) ;;
        *) fail '无法识别已检查的入口，未生成设置码。' ;;
    esac
    state=$(curl -q -fsS "$@" -w '|%{http_code}' "$origin/api/v1/auth/session") ||
        fail '未能核对所有者状态，未生成设置码。'
    case "$state" in
        '{"state":"setup"}|200') needs_setup=yes ;;
        '{"state":"anonymous"}|200') needs_setup=no ;;
        *) fail '无法识别所有者状态，未生成设置码。' ;;
    esac
}
finish() {
    config=./compose.yaml
    reviewed=$(deployment_state)
    if [ "$existing" = yes ]; then
        running_config=$(sha256sum < "$config")
        [ "$running_config" = "$approved_config" ] || fail '启动期间配置发生变化，请重新运行向导核对。'
    fi
    if [ "$agents" = 1 ]; then mcp=false; else mcp=true; fi
    # The saved oauth flag denotes extra preregistered clients only.
    if [ "$agents" = 3 ]; then preregistered=true; else preregistered=false; fi
    [ "$(setting origin)" = "$origin" ] && [ "$(setting mode)" = "$mode" ] &&
        [ "$(setting mcp)" = "$mcp" ] && [ "$(setting oauth)" = "$preregistered" ] ||
        fail '运行入口与确认的配置不一致，未生成设置码。'
    if [ "$mode" = proxy ]; then proxy_ready; fi
    unchanged
    owner_state
    say '' 'Prism 已就绪  ·  服务器本机入口检查通过' "  Web    $origin"
    if [ "$mcp" = true ]; then say "  MCP    $origin/mcp"; else say '  MCP    关闭'; fi
    say "  目录   $target" ''
    if [ "$needs_setup" = no ]; then
        say '已有所有者，请使用原账号登录。'
    else
        if [ "$existing" = yes ]; then
            say '尚未创建所有者。若已有有效设置码，可直接在 Web 中使用。'
            confirm '现在获取首次设置码？重新生成会使旧码立即失效。'
            if [ "$choice" = no ]; then
                say '本次未生成设置码。如需获取，请在安装目录的私有终端执行 sh prism.sh setup。'
                return
            fi
            kit doctor >/dev/null || fail '当前入口检查失败，未生成设置码。'
            owner_state
            if [ "$needs_setup" = no ]; then say '已创建所有者，请直接登录。'; return; fi
        fi
        [ -t 7 ] && [ -t 1 ] && [ -t 2 ] || fail '需要私有终端来显示首次设置码。'
        say '首次设置码  ·  仅限本人，10 分钟内有效，只能使用一次' \
            '请勿分享此屏幕。把下一行填入 Web 的“一次性码”，设置用户名和密码，点“创建账户并登录”。'
        kit setup || fail '未能生成设置码。请重新运行向导核对所有者状态。'
        say '' '已有有效设置码可直接使用。过期后在安装目录执行 sh prism.sh setup 重新生成。'
    fi
}

web_steps() {
    if [ "$mcp" != true ]; then
        say '' '登录 Web 后，点“新建文档”，写好后点“保存”。' \
            '以后要连接 Agent，可在“我的知识库”点“MCP 已关闭 · 查看接入方式”。'
        return
    fi
    if [ "${1:-}" = --restore ]; then
        say '' '恢复后的库已停用原有连接。登录 Web 后，请为每个 Agent 重新授权。'
    else
        say '' '登录 Web 后，给每个 Agent 单独授权。'
    fi
    say '1. 新建并保存一篇入口文档，或打开已有文档的最新版，点“授权 Agent”。' \
        '2. 选“只读”、“新增文档”或“修订文档”，点“复制接入指令”，发给可信的云端 Agent。' \
        '3. 在自己的浏览器核对 Prism 地址和客户端回调地址，选中文档，确认子文档范围和权限，再点“允许访问”。' \
        '   要让 Agent 新建子文档，授权时选“读取和新增”。授权后再告诉它要写什么。' \
        '不支持浏览器授权时，展开“使用 API Key（兼容方式）”生成密钥，只填在客户端的 Bearer Token 栏。' \
        '不要把设置码、密码或密钥发到聊天里。'
}

deploy() {
    # A second installer may have finished while we were answering prompts.
    # Serialize all writes and recheck the snapshot before touching the kit.
    lock=.$project.install.lock
    [ ! -L "$lock" ] && { [ ! -e "$lock" ] || [ -f "$lock" ]; } || fail '安装锁路径无效。'
    exec 9>>"$lock"
    flock -n 9 || fail '另一个安装进程正在运行。'
    [ ! -L "$target" ] || fail '安装目录不能是符号链接。'
    if [ "$invocation" = wizard ]; then unchanged; fi
    if [ -e "$target" ]; then
        [ -d "$target" ] || fail '安装路径已被其他文件占用。'
        printf '复用已有安装目录 %s\n' "$target"
    else
        stage=$(mktemp -d "$PWD/.$project.XXXXXXXX")
        trap 'rm -rf -- "$stage"' EXIT
        trap 'exit 1' HUP INT TERM
        # v0.9.1 keeps its existing release asset names.
        package=prism-ubuntu-$arch.tar.gz
        printf '正在下载 Prism %s (%s)...\n' "$tag" "$platform"
        curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 20 --max-time 900 \
            "https://github.com/zhengwn/prism/releases/download/$tag/$package" -o "$stage/$package"
        (cd "$stage" && printf '%s  %s\n' "$checksum" "$package" | sha256sum -c -) ||
            fail '下载文件不完整或与预期版本不符。'
        tar --no-same-owner --no-same-permissions -xzf "$stage/$package" -C "$stage"
        verify_files "$stage/$folder"
        mv -Tn -- "$stage/$folder" "$target"
        [ ! -e "$stage/$folder" ] || fail '安装目录已存在，未覆盖。'
    fi

    # Check the pinned manifest on every invocation. Keep versions and
    # architecture separate from runtime files generated by prism.sh.
    cd -P "$target"
    verify_files .
    if [ "$invocation" = wizard ]; then
        say '' '正在启动容器并检查入口。'
        kit up "$@" >/dev/null || fail "启动未完成。请检查上方提示，修正后重跑向导。目录 $target"
        finish
    elif [ "$invocation" = unattended ]; then
        # Non-TTY stdout also prevents the bundled up from issuing a code.
        status=0
        output=$(kit up "$@") || status=$?
        printf '%s\n' "$output"
        exit "$status"
    else
        kit up "$@"
        config=./compose.yaml
        mcp=$(setting mcp)
    fi
    web_steps "${1:-}"
}

has_terminal() {
    [ -t 1 ] && [ -t 2 ] && ( : </dev/tty ) 2>/dev/null
}

# Probe the options used below, not a distribution name or a version prefix.
# This also runs for --check, so use only anonymous pipes and read-only paths.
host_tools() {
    command -v docker >/dev/null 2>&1 || fail '找不到 docker。请安装 Docker Engine 和 Docker CLI，检查当前账号的 PATH。'
    for tool in sh curl tar gzip sha256sum stat realpath mv mktemp flock find awk grep sed tr cat cut dirname id od \
        mkdir rmdir chmod rm cmp sleep; do
        command -v "$tool" >/dev/null 2>&1 || fail "缺少 $tool。请安装该命令或将其目录加入当前账号的 PATH。"
    done
    curl -q --proto '=https' --proto-redir '=https' --version 2>/dev/null |
        grep -Eq '(^|[[:space:]])https([[:space:]]|$)' || fail '请使用支持 HTTPS、--proto 和 --proto-redir 的 curl。'
    # List an empty archive in memory. No extraction, temporary files or download.
    printf '%01024d' 0 | tr '0' '\000' | gzip -c | tar --no-same-owner --no-same-permissions -tzf - >/dev/null 2>&1 ||
        fail 'tar 需要 gzip 和 --no-same-owner、--no-same-permissions。请使用 GNU tar 和 gzip。'
    printf '%s  /dev/null\n' e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
        sha256sum --check --strict --status - 2>/dev/null ||
        fail 'sha256sum 需要 --check --strict --status。请在 PATH 中优先使用 GNU coreutils，部分 BusyBox 版本不支持。'
    stat -c %h /dev/null 2>/dev/null | grep -Eq '^[0-9]+$' &&
        stat -c %a /dev/null 2>/dev/null | grep -Eq '^[0-7]+$' ||
        fail '需要支持 stat -c %h 和 %a 的工具。请使用 GNU coreutils。'
    [ "$(realpath -e / 2>/dev/null)" = / ] || fail '需要 realpath -e。请使用 GNU coreutils。'
    mv -Tn --help >/dev/null 2>&1 || fail '需要 mv -Tn 防止覆盖已有目录。请使用 GNU coreutils。'
    find /dev/null -mindepth 0 -maxdepth 0 -exec true {} + >/dev/null 2>&1 ||
        fail 'find 需要 -mindepth、-maxdepth 和 -exec ... +。请使用 GNU findutils。'
    [ "$(printf x | od -An -N1 -tx1 2>/dev/null | tr -d ' \n')" = 78 ] ||
        fail '需要支持 od -An -N16 -tx1 的工具。请使用 GNU coreutils。'
}

docker_host() {
    endpoint=${DOCKER_HOST:-}
    if [ -z "$endpoint" ] || [ -n "${DOCKER_CONTEXT:-}" ]; then
        endpoint=$(docker context inspect --format '{{(index .Endpoints "docker").Host}}') ||
            fail '无法检查 Docker 上下文，请核对 docker context show。'
    fi
    case "$endpoint" in unix:///*) ;; *) fail '请在目标主机使用本机 Docker Unix socket，检查 DOCKER_HOST 和 DOCKER_CONTEXT。' ;; esac
    platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}') ||
        fail '无法连接本机 Docker。请检查 Docker Engine 是否运行，当前账号能否通过 docker version 看到 Server。'
    case "$platform" in linux/amd64|linux/arm64) ;; *) fail 'Docker 服务端需为 linux/amd64 或 linux/arm64。请用 docker version 核对 Server。' ;; esac
    docker compose version >/dev/null 2>&1 ||
        fail '需要 Docker Compose 插件。请安装后确认 docker compose version 可用，仅有 docker-compose 命令无法运行。'
    docker compose up --help | grep -Eq '(^|[[:space:]])--wait-timeout([[:space:]=]|$)' ||
        fail '请更新 Docker Compose 插件，使 docker compose up 支持 --wait-timeout。'
}

check_environment() {
    host_tools
    if [ "$1" = wizard ]; then
        stat -c '%d:%i' /dev/null 2>/dev/null | grep -Eq '^[0-9]+:[0-9]+$' &&
            stat -c '%d:%i:%s:%Y:%Z' /dev/null 2>/dev/null | grep -Eq '^[0-9]+(:[0-9]+){4}$' ||
            fail '向导需要 stat -c 支持设备号、inode、大小及修改和变更时间。请使用 GNU coreutils。'
        check_menu_clock
    fi
    docker_host
    case "${HOME:-}" in /*) ;; *) fail 'HOME 必须为绝对路径。' ;; esac
    [ -d "$HOME" ] && [ -w "$HOME" ] && [ -x "$HOME" ] || fail '请用对 HOME 目录有写入和进入权限的安装账号运行。'
}

check_only() {
    menu_second=''
    check_environment wizard
    say "环境自检通过  ·  本机 Docker $platform  ·  Compose 支持 up --wait-timeout" \
        '安装工具和 HOME 目录权限检查通过。未检查网络、证书、端口和现有部署，未下载或安装。'
    exit 0
}

main() {
    # Only an explicit option may start a deployment without prompting.
    # Keep --interactive as an alias for older published commands.
    case "${1:-}" in
        -h|--help)
            printf '%s\n' 'Prism Linux Docker 安装（本机 Docker Engine，linux/amd64 或 linux/arm64）' \
                'sh install.sh                     在私有终端启动向导，选 5 仅检查环境并退出' \
                'sh install.sh --check             供自动化自检，无需交互，不下载或安装' \
                'sh install.sh --https prism.example.com --mcp  开启 HTTPS 和云端 Agent 浏览器授权，兼容 API Key' \
                'sh install.sh --proxy prism.example.com --mcp  使用宿主机已有的 HTTPS 代理' \
                '--oauth-client ID URI 可选，用于额外预登记客户端。' \
                'sh install.sh --non-interactive   自动复用配置，首次仅启用本机 Web' \
                '--non-interactive 可放在部署参数之前，禁止自动显示设置码。' \
                '--interactive 等同于无参数调用，不能与部署参数混用。'
            exit 0 ;;
        --check) [ "$#" = 1 ] || fail '--check 仅用于环境自检，请单独使用。'; check_only ;;
        '') [ "$#" = 0 ] || fail '部署参数不能为空。'; invocation=wizard ;;
        --interactive) shift; [ "$#" = 0 ] || fail '--interactive 请单独使用。'; invocation=wizard ;;
        --non-interactive) shift; invocation=unattended ;;
        *) invocation=parameters ;;
    esac
    # A registered OAuth client ID may itself look like a mode switch.
    client_id=no
    for option do
        if [ "$client_id" = yes ]; then client_id=no; continue; fi
        case "$option" in
            --oauth-client) client_id=yes ;;
            --check) fail '--check 仅用于环境自检，请单独使用。' ;;
            --interactive|--non-interactive) fail '交互模式选项必须单独放在最前面，不能混用。' ;;
        esac
    done
    tag=v0.9.1
    # Compose project names cannot contain version dots.
    project=prism-v0-9-1
    folder=prism-$tag
    if [ "$invocation" = wizard ]; then
        has_terminal ||
            fail '交互安装需要私有终端。请勿重定向输出，自动化安装请明确使用 --non-interactive。'
        exec 7</dev/tty
        target=${HOME:-}/$folder
        start_menu
    elif [ "$invocation" = parameters ] && ! has_terminal; then
        # A detached job may still inherit terminal outputs.
        invocation=unattended
    fi
    check_environment "$invocation"
    case "$platform" in
        linux/amd64)
            arch=amd64
            checksum=__AMD64_SHA256__
            manifest=__AMD64_MANIFEST__
            ;;
        linux/arm64)
            arch=arm64
            checksum=__ARM64_SHA256__
            manifest=__ARM64_MANIFEST__
            ;;
    esac
    [ "${#checksum}" = 64 ] && [ "${#manifest}" = 64 ] || fail '请使用 GitHub Release 附件中的 install.sh。'

    cd -P "$HOME"
    target=$PWD/$folder
    [ ! -L "$target" ] || fail '安装目录不能是符号链接。'
    if [ "$invocation" = wizard ]; then
        menu_unchanged
        if [ -e "$target" ]; then verify_files "$target"; fi
        wizard
    else
        deploy "$@"
    fi
}

main "$@"
