# Argo_XHTTP_HY2

**安装时运行 `node index.js`，日常运行由 systemd 直接启动 Rust `launcher`。** 安装器下载组件、生成配置并试运行，测试通过后停止所有测试进程。你可以检查生成的服务文件，再决定何时上线。无需 `npm install`，也无需在 VPS 编译 Rust。

## 首次部署

以下以使用 systemd 的 Debian 12/13 或 Ubuntu 24.04、Linux amd64/arm64 为例。用 root 执行管理命令，安装测试和正式服务使用独立账户。已有旧版部署请先阅读[更新或迁移](#更新或迁移)。

### 1. 准备域名和网络

双协议示例使用两个不同的域名。按实际情况替换示例域名和端口。

| 用途 | 示例 | 部署前完成 |
| --- | --- | --- |
| 直连 HTTPS 和 HY2 | `hy2.example.com` | 将 DNS 记录指向 VPS，关闭 Cloudflare 代理。准备仅限该区域的 DNS API 令牌，授予 Zone Read 和 DNS Edit 权限。 |
| Argo XHTTP | `tunnel.example.com` | 创建固定 Tunnel，保存隧道令牌。把公网域名的全部路径转发到 `http://127.0.0.1:8080`。关闭 HTTP2 Origin，清空 Origin Server Name 和 HTTP Host Header。 |

- 在 VPS 防火墙和云安全组放行入站 TCP 443 与 UDP 443，分别用于 Ferron 和 HY2。仅使用隧道且关闭公网 HTTPS 时无需这两个入站端口。
- 允许 DNS 查询、出站 HTTPS 下载和证书申请。使用 Tunnel 时还要允许出站 UDP 7844。TCP 8080 和 8001 仅供本机使用，请勿开放到公网。
- 仅部署 HY2 或仅部署 Tunnel 时，只需准备相应的一行。Tunnel 域名不需要在 VPS 上申请证书。

### 2. 安装依赖并拉取项目

```sh
apt-get update
apt-get install -y git nodejs ca-certificates musl openssl curl nano
node --version
uname -m
git clone --depth 1 --filter=blob:none --sparse --branch main \
  https://github.com/happytrudy/Node.js.git /opt/Node.js
cd /opt/Node.js
git sparse-checkout set Argo_XHTTP_HY2
cd Argo_XHTTP_HY2
```

确认 Node.js 为 18 或更高版本，架构为 `x86_64` 或 `aarch64`。保留 `prebuilt/` 和 `site/`。安装器会选择对应架构的启动器，解压并校验 SHA-256。使用单架构部署包时直接解压到最终目录，包内已附带 `launcher`，跳过 Git 命令。

### 3. 创建运行账户并填写配置

在项目目录执行以下命令。目录的粘滞位保护 root 拥有的源码，运行账户可以创建自己的配置文件。

```sh
id argo-xhttp-hy2 >/dev/null 2>&1 || useradd --system --user-group \
  --no-create-home --home-dir "$PWD" --shell /usr/sbin/nologin argo-xhttp-hy2
chown root:argo-xhttp-hy2 .
chmod 1770 .
if [ ! -e /etc/argo-xhttp-hy2.env ]; then
  install -m 0600 argo-xhttp-hy2.env.example /etc/argo-xhttp-hy2.env
fi
openssl rand -hex 32
cat /proc/sys/kernel/random/uuid
nano /etc/argo-xhttp-hy2.env
```

把上面两条生成命令的输出分别填入 `HY2_PASSWORD` 和 `UUID`。迁移时沿用原值。环境文件每行一个变量，不加 `export`。以下为双协议示例，保存前替换域名和所有占位值。

```ini
CERT_DOMAIN=hy2.example.com
CF_API_TOKEN=替换为DNS令牌
HY2_PORT=443
HY2_PASSWORD=替换为随机密码
ARGO_AUTH=替换为固定隧道令牌
ARGO_DOMAIN=tunnel.example.com
UUID=替换为UUIDv4
FERRON_HTTP_PORT=8080
XHTTP_PORT=8001
```

只用 HY2 时留空 `ARGO_AUTH` 和 `ARGO_DOMAIN`。只用 Tunnel 时设 `HY2_PORT=0`，留空 `CERT_DOMAIN` 和 `CF_API_TOKEN`。替换示例首页时，只把公开内容放入 `site/`。

### 4. 安装并试运行

以下命令用独立账户执行一次 `node index.js`，从上一步的环境文件读取配置，并授予试运行绑定 443 端口所需的权限。等待命令结束后再继续。

```sh
systemd-run --wait --pipe --collect \
  --uid=argo-xhttp-hy2 --gid=argo-xhttp-hy2 --working-directory="$PWD" \
  -p EnvironmentFile=/etc/argo-xhttp-hy2.env \
  -p AmbientCapabilities=CAP_NET_BIND_SERVICE \
  /usr/bin/node index.js
```

**沿用原来的直接启动方式**也可以。如果当前账户能写项目目录、读取网站并绑定所选端口，可以直接填写 `index.js` 顶部的 `REQUIRED`、`OPTIONAL` 或导出同名环境变量，然后只执行下面这一条命令。两种方式任选其一。

```sh
node index.js
```

直接运行时不会自动加载 `/etc/argo-xhttp-hy2.env`。环境变量优先于脚本内的值。请勿提交含真实凭据的脚本。生成的服务沿用运行 Node.js 的 UID 和 GID，直接用 root 运行会使正式服务也使用 root。

试运行会检查本次启动的组件是否监听对应端口。启用 HTTPS 时等待有效证书，启用 Tunnel 时等待 cloudflared 注册连接。启动测试阶段最长等待 180 秒，全部就绪并持续 2 秒后停止测试进程。看到 `试运行已结束` 后再安装服务。若出现错误，请先排查原因，不要使用上次遗留的服务文件继续安装。

成功后会生成以下文件。

| 文件 | 用途 |
| --- | --- |
| `argo.service`、`argo.services` | 两份内容相同的 systemd 单元文件。安装时使用单数后缀 `.service`。文件包含绝对路径，不包含令牌。 |
| `.tmp/launcher.json` | Rust 运行所需的配置和凭据，权限为 0600，请勿公开。 |
| `.tmp/ferron.kdl`、`.tmp/xray.json`、`.tmp/sing-box.json` | 启用组件的配置文件。 |
| `sub.txt`、`.tmp/hy2-client.json` | 按配置生成的订阅和客户端配置。 |

安装命令不会修改 `/etc` 或启用服务。端口冲突、子进程退出、等待超时或收到中断信号时，试运行会停止并以非零状态退出。失败时恢复之前的配置和订阅，已下载的程序和证书缓存会保留。

### 5. 启用 systemd 并设置开机启动

在安装成功的项目目录中，以 root 运行以下命令。首次从旧版迁移时，先停止旧服务，避免两个服务使用相同端口。新流程使用生成的 `argo.service`。请检查 `User`、`Group`、`WorkingDirectory` 和 `ExecStart`，确认路径和账户正确。无需同时安装旧版的 `system.service`。

```sh
cat argo.service
systemd-analyze verify "$PWD/argo.service"
install -m 0644 argo.service /etc/systemd/system/argo.service
systemctl daemon-reload
systemctl enable --now argo.service
systemctl status argo.service --no-pager
journalctl -u argo.service -n 50 --no-pager
```

systemd 直接运行 `launcher --run-only`，读取本地配置，无需 Node.js，不检查更新、不下载程序、不重新查询公网 IP 或生成订阅。Rust 负责子进程管理和证书轮换。正常重启使用 `systemctl restart argo.service`。

### 6. 验证服务并获取订阅

```sh
systemctl is-active argo.service
systemctl is-enabled argo.service
systemctl show -p MainPID -p ExecStart -p MemoryCurrent argo.service
```

预期状态分别为 `active` 和 `enabled`，启动命令包含 `launcher --run-only`。`MemoryCurrent` 统计整个服务组。启用 Tunnel 后可在 VPS 上执行 `curl -fsS http://127.0.0.1:8080/` 查看首页。再从外部网络分别访问配置的域名，并用客户端测试实际连接。

在项目目录内执行以下命令查看订阅。解码结果中含有密码和 UUID，只在自己的终端查看。仅启用隧道且留空 `ARGO_DOMAIN` 时不会生成订阅。

```sh
if [ -f sub.txt ]; then
  base64 -d sub.txt
  printf '\n'
fi
```

| 遇到的问题 | 先检查 |
| --- | --- |
| 端口占用 | 用 `ss -lntup` 核对监听进程，确认旧启动器和旧服务都已停止。 |
| 等待证书超时 | 核对 `CERT_DOMAIN`、DNS 令牌的区域权限和颁发机构连通性。 |
| 隧道注册失败 | 核对 `ARGO_AUTH` 是否为正确的隧道令牌，以及出站 UDP 7844 是否可用。 |
| 启动后访问异常 | 查看 `journalctl -u argo.service -n 100 --no-pager`，核对目录权限、网站目录和 Tunnel 回源地址。 |

## 更新或迁移

- 从旧版升级时，保留原来的 `.tmp/`、网站和凭据。先备份旧版 `index.js` 中填写的参数，再换成新版文件。用原来的 UUID、密码和路径可避免更换订阅。旧版 systemd 服务若名为 `argo-xhttp-hy2.service`，请先执行 `systemctl disable --now argo-xhttp-hy2.service`。
- 修改环境文件后，单独重启服务不会读取新值。执行 `systemctl stop argo.service`，按第 4 步用原方式重新试运行，成功后执行 `systemctl start argo.service`。迁移目录或更换账户后，确认运行账户可读写 `.tmp/` 和 `sub.txt`，再按第 5 步重新安装单元。
- 已有完整程序时可以运行 `node index.js --offline`，跳过下载、更新和公网 IP 查询。未提供 `SERVER_IP` 时使用 `CERT_DOMAIN`。此选项仍会试运行服务，Cloudflare Tunnel 注册和证书签发仍需联网。
- 原有独立启动方式 `./launcher`、`./launcher --check` 和 `./launcher --offline` 仍可用，使用当前环境变量。请勿在同一目录内与新服务混用，避免覆盖配置。

## 从 Caddy 升级

1. 保留原有的域名、凭据和网站目录。先停止旧启动器，避免占用同一个 TCP 端口。旧的 `CADDY_HTTPS_PORT` 仍可用，`FERRON_HTTPS_PORT` 优先。
2. 将 Cloudflare Tunnel 公网路由的 Service 改为 **`http://127.0.0.1:8080`**，关闭 HTTP2 Origin，清除原来的回源 SNI 和 HTTP Host Header 覆盖。若设置了 `FERRON_HTTP_PORT`，请替换 8080。不要对公网开放本机回源端口和 Xray 端口。
3. 运行 `node index.js`。Ferron 首次申请证书需要时间，签发成功前公网 HTTPS 和 HY2 可能暂时不可用。本机 HTTP 回源不依赖证书。原 Caddy 缓存 `.tmp/certificates/` 留作回滚，Ferron 不读取该目录。以后请持久化 `.tmp/ferron-tls/`，其中包含 ACME 缓存和导出的证书、私钥。

## 必填配置

用 `HY2_PORT` 启用 HY2，用 `ARGO_AUTH` 启用固定隧道，至少启用一项。启用 HY2 时必须配置公网 HTTPS。仅运行隧道时，留空 `CERT_DOMAIN` 和 `CF_API_TOKEN` 可只启动本机 HTTP。

| 适用范围 | 变量 | 说明 |
| --- | --- | --- |
| 公网 HTTPS | `CF_API_TOKEN` | Cloudflare DNS-01 令牌，只需对 `CERT_DOMAIN` 所在区域有 Zone:Read 和 DNS:Edit 权限。 |
| 公网 HTTPS | `CERT_DOMAIN` | Ferron 唯一申请和续期证书的域名。启用 HY2 时，直连解析指向服务器并关闭 CDN 代理。 |
| Hysteria2 | `HY2_PORT` | 直连 UDP 端口，需放行。留空或设为 `0` 关闭 HY2。 |
| Argo XHTTP | `ARGO_AUTH` | 对应的 Cloudflare Tunnel 令牌。 |

## 可选配置

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HY2_PASSWORD` | 按主机名派生 | 建议显式设置随机强密码。 |
| `HY2_MASQUERADE_URL` | 当前 Ferron HTTPS 站点 | 留空自动使用 `CERT_DOMAIN` 和 `FERRON_HTTPS_PORT`。可显式填写同一站点的 HTTPS 根地址，填 `file` 恢复原来的静态目录模式。 |
| `SERVER_IP` | 自动查询，失败时用 `CERT_DOMAIN` | HY2 客户端连接地址，支持 IPv4、IPv6 或域名。 |
| `HY2_UP_MBPS` | `1000` | 客户端 Brutal 上传速率，正整数 Mbps。 |
| `HY2_DOWN_MBPS` | `1000` | 客户端 Brutal 下载速率，正整数 Mbps。 |
| `ACME_EMAIL` | 留空 | Ferron 申请证书的联系邮箱。 |
| `ACME_DIRECTORY_URL` | `https://acme-v02.api.letsencrypt.org/directory` | 所有站点的 ACME 服务地址。 |
| `FERRON_HTTPS_PORT` | 跟随 HY2 端口，仅隧道时为 `443` | Ferron 的 TCP 端口，可与 HY2 的 UDP 端口同号。 |
| `FERRON_HTTP_PORT` | `8080` | 仅在启用 Argo 时监听 `127.0.0.1`，与 HTTPS、Xray 的 TCP 端口互不相同。 |
| `SITE_ROOT` | `site` | Ferron 和 HY2 共用的公开静态目录，仅放可公开的文件。 |
| `ARGO_DOMAIN` | 留空 | 公网隧道域名，仅用于生成 XHTTP 订阅中的 SNI 和 Host。留空仍可运行隧道，跳过 XHTTP 链接。 |
| `ARGO_PROTOCOL` | `quic` | 隧道传输协议，当前仅支持 QUIC。 |
| `ARGO_CONNECTIONS` | `1` | 隧道连接数，范围 1–4。 |
| `UUID` | 按主机名派生 | 建议显式设置随机 UUID v4。 |
| `XHTTP_PORT` | `8001` | Xray 本机 TCP 端口，不能与 Ferron 的 TCP 端口相同。 |
| `XHTTP_PATH` | `/<UUID>-xhttp` | XHTTP 路径。 |
| `CFIP` | `www.teamviewer.com` | XHTTP 订阅连接地址。 |
| `CFPORT` | `443` | XHTTP 订阅连接端口。 |

## HY2 客户端

启动后将 `.tmp/hy2-client.json` 的 `outbounds` 项合并到 sing-box 1.14+ 客户端，并让流量走 `hy2-out`。
该文件只包含出站配置。通用 Base64 订阅 `sub.txt` 保留原有链接，导入链接的客户端可能使用自己的握手和拥塞控制默认值。

- sing-box 使用内置 Chrome QUIC 握手模拟（`disable_chrome_parrot: false`），以减少握手指纹特征。该功能在客户端生效，使用 ECDSA 或 RSA 证书。
- 客户端同时设置上下行带宽以启用 Hysteria Brutal，服务端接受客户端带宽。请按实际可用速率调整，过高可能增加丢包和延迟。

## HY2 伪装与部署检查

默认情况下，sing-box 把未认证的 HTTP/3 网站请求通过 HTTPS 转给 Ferron，并将 Host 改为本站地址。Ferron 仅监听 TCP 上的 HTTP/1.1 和 HTTP/2。两者可以共用端口号。已认证的 HY2 连接仍由 sing-box 处理。

例如，`CERT_DOMAIN=hy2.example.com` 且 Ferron 监听 TCP 443 时，留空等同于 `HY2_MASQUERADE_URL=https://hy2.example.com`。若 Ferron 监听 9443，自动使用 `https://hy2.example.com:9443`。不接受其他域名、用户信息、子路径或查询串，避免把请求头和 Cookie 交给其他站点。

升级后请检查以下几项。

1. 确保 VPS 自身能通过 `CERT_DOMAIN` 访问 Ferron，并能验证证书。若 VPS 无法通过公网地址访问自身，HTTP/3 回源可能返回 502。可将 VPS 本机的该域名解析到 `127.0.0.1`，或设置 `HY2_MASQUERADE_URL=file` 后重启。
2. 放行网站 TCP 端口和 HY2 UDP 端口，保持 Xray 仅监听本机。请在支持 HTTP/3 的外部客户端上分别检查两条路径。按实际端口替换示例中的 443，比较首页和不存在的路径的状态码与正文。

   ```sh
   curl --http2 -i https://hy2.example.com:443/
   curl --http3-only -i https://hy2.example.com:443/
   ```

3. 显式设置独立随机的 `HY2_PASSWORD` 和 UUID v4。默认值由主机名派生，主机名可能公开或重复。默认 `XHTTP_PATH` 含 UUID，建议另设独立路径，并限制日志访问。更改凭据或路径后重新导入订阅。仅修改伪装地址无需更换订阅。
4. `SITE_ROOT` 仅放公开内容，避免指向项目目录。HTTP/3 和 HTTPS 网站共用内容无法保证流量不可识别。直连域名仍公开 VPS 地址，网络限制 UDP 时 HY2 可能无法连接。当前 XHTTP 链接指定 `h3`，隧道进程也固定使用 QUIC，不能保证在 UDP 受限时自动切换到 TCP。

## 回源、续期和更新

Ferron 2 的 `listen_ip` 作用于整个进程。双入口使用两个 Ferron 实例，启动器只生成一份 `.tmp/ferron.kdl`。实例通过 `--config-string` 引用该文件并选择不同的配置段。请通过启动器运行，单独用 `-c` 加载片段文件不会启动完整站点。

| 入口 | 处理方式 |
| --- | --- |
| 公网 HTTPS | 只提供静态文件。仅此实例接收 Cloudflare DNS 令牌。 |
| 本机 HTTP | 提供相同的静态文件。仅 `XHTTP_PATH` 及其子路径由 Ferron 通过本机 HTTP/2 明文连接转发到 Xray。 |

在 Cloudflare Tunnel 后台保留公网路由，配置全路径回源。cloudflared 必须与 Ferron 使用同一网络命名空间。客户端到 Cloudflare 仍使用 HTTPS。启动器使用固定隧道令牌，无法代替你修改 Cloudflare 后台已有的路由。

| Tunnel 设置 | 值 |
| --- | --- |
| Service | `http://127.0.0.1:<FERRON_HTTP_PORT>` |
| Origin Server Name、HTTP Host Header | 留空 |
| HTTP2 Origin | 关闭，使用 HTTP/1.1 回源 |

在 VPS 本机运行 `curl -i http://127.0.0.1:8080/` 检查首页，按需替换端口。

若需要生成 XHTTP 订阅，填入 `ARGO_DOMAIN` 即可，Ferron 不会为它申请证书。留空时双协议订阅仅包含 HY2，仅运行隧道时会移除旧的 `sub.txt`。手动配置客户端时仍使用公网隧道域名作为 SNI 和 Host。

Ferron 统一申请和续期证书。Rust 启动器校验域名、有效期和私钥后，将完整证书对原子切换到 `.tmp/hy2-tls/`。
首次签发期间每 5 秒检查一次，证书就绪后启动 sing-box。XHTTP 可独立运行。
之后每分钟检查，证书变化时先执行 `.tmp/sb check`，通过后只向 sing-box 发送 `SIGHUP`。重载时现有 HY2 连接可能需要重连。

## Linux 运行环境

sing-box 下载官方 `linux-amd64-musl` 或 `linux-arm64-musl` 包。Xray 和 cloudflared 使用对应架构的官方静态程序，Ferron 固定使用经过联测的官方 2.8.1 Linux musl 版。
启动器在执行前检查 ELF 架构和动态加载器。若某个程序需要动态 musl 加载器，系统必须提供对应架构的 musl 运行库。已有 glibc 版本会触发重新下载，无法获取兼容版本时停止启动。

联网安装时检查所需的 sing-box 和 Xray 正式版，更新失败时复用兼容的本地版本。首次安装遇到网络超时、连接中断或 HTTP 5xx 时，间隔 2 秒重试一次。cloudflared 在本地缺失或不可用时下载，Ferron 锁定为 2.8.1。下载时校验 SHA-256，Ferron 使用内置摘要，其余使用 GitHub 发布元数据中的摘要。复用已有程序时只检查运行格式和版本，务必限制目录写权限。

下载和解压使用 32 KiB 复制缓冲区，压缩包暂存在 `.tmp/` 所在文件系统。启动器只提取目标文件，校验版本后原子替换。下载文件和解压出的程序分别限制为 100 MiB。若更新时需同时保留旧版，请为临时文件额外预留至少 200 MiB 的磁盘空间。解压过程无需外部 tar 或 unzip。启动器用目录锁防止同一目录重复运行，受管子进程异常退出后约 3 秒重启。

| 程序 | 本地可执行文件 |
| --- | --- |
| sing-box | `.tmp/sb` |
| cloudflared | `.tmp/cf` |
| Ferron 2.8.1 | `.tmp/fr` |
| Xray | `.tmp/xy` |

首次升级时，启动器自动将已启用程序的旧文件改为短文件名。若新旧文件同时存在，优先使用短文件名并保留旧文件。

请持久化证书存储，勿公开 `.tmp/` 或 `sub.txt`。订阅采用 Base64 编码，任何能读取它的人都能获得连接凭据。

## 从源码构建

在有足够内存的 Linux 构建机上安装 Rust、对应的 musl 目标、C 编译工具链和 GNU tar。下列示例适用于 x86_64 构建机。证书测试需要 OpenSSL 命令行工具。构建脚本会同时更新 `prebuilt/` 和 `dist/`。

```sh
rustup target add x86_64-unknown-linux-musl
cargo test --locked --target x86_64-unknown-linux-musl
./build.sh amd64
node --test tests/setup.test.js
(cd dist && sha256sum -c SHA256SUMS)
```

在 ARM64 构建机上使用 `aarch64-unknown-linux-musl` 和 `./build.sh arm64`。在 x86_64 上交叉编译两个架构时，可使用 Clang、LLVM ar 和 rust-lld。以下示例中的 `llvm-ar` 可按本地安装的名称调整。

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
export CC_aarch64_unknown_linux_musl=clang
export AR_aarch64_unknown_linux_musl=llvm-ar
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
./build.sh amd64 arm64
```
