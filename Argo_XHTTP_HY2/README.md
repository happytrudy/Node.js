# Argo_XHTTP_HY2

适用于 Linux amd64 和 arm64。部署包内的 Rust 启动器采用静态 musl 构建，VPS 无需安装 Node.js、npm 或 Rust。双协议部署时，Ferron 的公网 HTTPS 和本机 HTTP 共用同一个 `SITE_ROOT`。Ferron 关闭 HTTP/3，UDP 留给 sing-box。

## 部署和升级

1. 运行 `uname -m`，`x86_64` 选 amd64，`aarch64` 选 arm64。首次部署将相应的 `Argo_XHTTP_HY2-linux-*.tar.gz` 解压到独立、可写的目录，保留 `site/`。部署包附带示例首页，已有网站请只复制 `launcher`，避免覆盖网站。
2. 从 Node.js 版升级时，把原来写在 `index.js` 中的设置移到服务的环境变量中。沿用原来的环境变量、网站目录和 `.tmp/`。保持主机名或显式指定原有 UUID 和密码，避免已有订阅失效。程序按可执行文件所在目录定位 `.tmp/`、`sub.txt` 和相对路径。
3. 配好环境变量后运行 `./launcher --check`。该命令只检查参数，不下载、不写文件、不启动服务，无法验证令牌、DNS、证书、端口占用或上游连通性。
4. 停止旧服务，将启动命令从 `npm start` 或 `node index.js` 改为 `./launcher`。如果原来用 systemd，请将 `ExecStart` 改成启动器的绝对路径，并保留原来的环境变量配置。服务进程会保持前台运行。向启动器发送 SIGTERM 或 SIGINT 可停止子进程。

首次运行需联网下载所选服务程序。已预置程序时可用 `./launcher --offline` 跳过下载、更新和公网 IP 查询。未提供 `SERVER_IP` 时使用 `CERT_DOMAIN`。此选项只限制启动器，Ferron 和 cloudflared 仍可联网。

## 使用 systemd 管理服务

部署包中的 `system.service` 安装后命名为 `argo-xhttp-hy2.service`。默认目录为 `/opt/Argo_XHTTP_HY2`。服务使用独立账户运行，保留绑定 443 等低端口的权限。启动前自动执行 `launcher --check`。请勿将程序或网站放在 `/root` 或 `/home` 下，服务已启用 `ProtectHome=yes`。

首次安装时，在部署包解压目录中以 root 运行以下命令。请使用独立的解压目录，避免与安装目录重合。

```sh
app=/opt/Argo_XHTTP_HY2
id argo-xhttp-hy2 >/dev/null 2>&1 || useradd --system --user-group \
    --no-create-home --home-dir "$app" --shell /usr/sbin/nologin argo-xhttp-hy2
install -d -o root -g argo-xhttp-hy2 -m 1770 "$app"
install -o root -g root -m 0755 launcher "$app/launcher"
if [ ! -e "$app/site" ]; then
    install -d -m 0755 "$app/site"
    install -m 0644 site/index.html "$app/site/index.html"
fi
if [ ! -e /etc/argo-xhttp-hy2.env ]; then
    install -o root -g root -m 0600 argo-xhttp-hy2.env.example /etc/argo-xhttp-hy2.env
fi
install -m 0644 system.service /etc/systemd/system/argo-xhttp-hy2.service
systemctl daemon-reload
```

编辑 `/etc/argo-xhttp-hy2.env`，每行填写一个 `变量名=值`，不要加 `export`。双协议部署请填写 `CERT_DOMAIN`、`CF_API_TOKEN`、`ARGO_AUTH` 和订阅所用的 `ARGO_DOMAIN`。建议指定独立的 `HY2_PASSWORD` 和 UUID v4。仅运行隧道时，将 `HY2_PORT` 改为 `0`。仅运行 HY2 时，留空 `ARGO_AUTH` 和 `ARGO_DOMAIN`。

迁移时先停止旧服务，保留原有网站和完整的 `.tmp/`，确保服务账户能读取网站。若迁入了旧的运行文件，在新目录内调整其所有权。安装目录的粘滞位可防止服务账户替换 root 拥有的启动器，因此旧的 `sub.txt` 也需交给服务账户。

```sh
cd /opt/Argo_XHTTP_HY2
if [ -d .tmp ]; then chown -hR argo-xhttp-hy2:argo-xhttp-hy2 .tmp; fi
if [ -f sub.txt ]; then chown -h argo-xhttp-hy2:argo-xhttp-hy2 sub.txt; fi
```

配置完成后启用并检查服务。

```sh
systemctl enable --now argo-xhttp-hy2.service
systemctl status argo-xhttp-hy2.service --no-pager
journalctl -u argo-xhttp-hy2.service -n 50 --no-pager
```

修改环境文件后执行 `systemctl restart argo-xhttp-hy2.service`。启动器异常退出时，systemd 等待 10 秒再重启。若 120 秒内已启动 5 次导致触发限制，修复配置后先执行 `systemctl reset-failed argo-xhttp-hy2.service` 再启动。服务处于运行状态时，证书签发和隧道连接仍可能在进行，请查看日志确认。

## 从 Caddy 升级

1. 保留原有的域名、凭据和网站目录。先停止旧启动器，避免占用同一个 TCP 端口。旧的 `CADDY_HTTPS_PORT` 仍可用，`FERRON_HTTPS_PORT` 优先。
2. 将 Cloudflare Tunnel 公网路由的 Service 改为 **`http://127.0.0.1:8080`**，关闭 HTTP2 Origin，清除原来的回源 SNI 和 HTTP Host Header 覆盖。若设置了 `FERRON_HTTP_PORT`，请替换 8080。不要对公网开放本机回源端口和 Xray 端口。
3. 运行 `./launcher`。Ferron 首次申请证书需要时间，签发成功前公网 HTTPS 和 HY2 可能暂时不可用。本机 HTTP 回源不依赖证书。原 Caddy 缓存 `.tmp/certificates/` 留作回滚，Ferron 不读取该目录。以后请持久化 `.tmp/ferron-tls/`，其中包含 ACME 缓存和导出的证书、私钥。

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

启动时检查所需的 sing-box 和 Xray 正式版，更新失败时复用兼容的本地版本。首次安装遇到网络超时、连接中断或 HTTP 5xx 时，间隔 2 秒重试一次。cloudflared 在本地缺失或不可用时下载，Ferron 锁定为 2.8.1。下载时校验 SHA-256，Ferron 使用内置摘要，其余使用 GitHub 发布元数据中的摘要。复用已有程序时只检查运行格式和版本，务必限制目录写权限。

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

在有足够内存的 Linux 构建机上安装 Rust、对应的 musl 目标、C 编译工具链和 GNU tar。下列示例适用于 x86_64 构建机。证书测试需要 OpenSSL 命令行工具。部署机只需解压构建产物。

```sh
rustup target add x86_64-unknown-linux-musl
cargo test --locked --target x86_64-unknown-linux-musl
./build.sh amd64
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
