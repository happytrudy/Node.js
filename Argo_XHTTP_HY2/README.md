# Argo_XHTTP_HY2

在 `index.js` 顶部填写配置，每次运行同一条命令。

```sh
node index.js
```

程序会检查并按需下载二进制文件，重新生成配置、订阅和 `s6_services/`，然后在前台启动并管理各项服务。按 Ctrl+C 停止。修改配置后，停止旧进程再运行同一条命令即可。无需 npm 安装依赖、环境文件或独立启动器。

## 首次部署

支持 Linux amd64 和 arm64，使用 Node.js 18 或更高版本。以下用 Debian 或 Ubuntu 举例。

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
apt-get install -y git nodejs ca-certificates musl openssl curl nano tar gzip
node --version
uname -m
git clone --depth 1 --filter=blob:none --sparse --branch main \
  https://github.com/happytrudy/Node.js.git /opt/Node.js
cd /opt/Node.js
git sparse-checkout set Argo_XHTTP_HY2
cd Argo_XHTTP_HY2
```

### 3. 填写配置并运行

用有目录写权限和端口绑定权限的账户执行。绑定 443 需要相应权限，也可以选择允许当前账户使用的高端口。

```sh
chmod 600 index.js
openssl rand -hex 32
cat /proc/sys/kernel/random/uuid
nano index.js
node index.js
```

直接修改顶部 `REQUIRED` 和 `OPTIONAL` 中已有的字段，保留引号和逗号。前两条生成命令的输出可分别用作 `HY2_PASSWORD` 和 `UUID`。已有部署请沿用原值。请勿提交含真实凭据的脚本。

- 双协议填写 `CF_API_TOKEN`、`CERT_DOMAIN`、`HY2_PORT` 和 `ARGO_AUTH`。要生成 XHTTP 订阅，再填 `ARGO_DOMAIN`。
- 只用 HY2 时留空 `ARGO_AUTH` 和 `ARGO_DOMAIN`。
- 只用 Tunnel 时可以仅填写 `ARGO_AUTH`，使用本机 HTTP 网站作为回源。
- 为兼容已有部署，非空的同名环境变量仍可覆盖脚本值。无需重复填写。

### 4. 验证与订阅

启用 Tunnel 后，在另一个终端检查本机 HTTP 站点。按实际端口替换 8080。订阅包含凭据，只在自己的终端查看。

```sh
curl -fsS http://127.0.0.1:8080/
base64 -d sub.txt
```

`.tmp/` 保存程序、配置、令牌和证书。请持久化该目录并限制访问。只在 `site/` 放公开内容。

## s6-overlay（可选）

脚本固定生成在与 `index.js` 同级的 `s6_services/` 下。从其他目录调用也会写到这里。若只想生成脚本交给 s6 管理，在最终运行路径执行以下命令。该模式会准备程序和配置，然后退出。

```sh
node index.js --generate-only
```

在已使用 s6-overlay 的容器中，可以在启动 `/init` 前把生成的服务目录复制到 `/etc/services.d/`。容器内的项目绝对路径和权限必须与生成时一致。保留项目的 `.tmp/` 和网站目录。不要同时用 Node.js 和 s6 管理同一组服务。

```sh
mkdir -p /etc/services.d
cp -a s6_services/* /etc/services.d/
```

| 服务目录 | 运行程序 |
| --- | --- |
| `ferron` | 单个 Ferron 进程，按配置提供公网 HTTPS 和本机 HTTP 回源 |
| `xray` | Xray |
| `cloudflared` | Cloudflare Tunnel |
| `sing-box` | Hysteria2 |

只生成已启用的服务。每个目录都有可执行的 `run`、`pause`、`resume`。s6 运行 `run` 后直接管理对应程序，无需 Node.js 常驻。脚本不写入令牌明文。暂停会保留进程、内存和占用的端口，恢复后继续运行。

```sh
./s6_services/xray/pause
./s6_services/xray/resume
```

以上操作也适用于前台 Node.js 管理的进程。如果需要完整停止和重新启动 s6 服务，可在容器内执行以下命令。

```sh
s6-svc -d /run/service/xray
s6-svc -u /run/service/xray
```

从双进程版升级时，重新生成会清理项目内旧的 `ferron-http`、`ferron-https` 脚本及旧令牌。若之前已复制到 `/etc/services.d/`，请移除其中的这两个旧目录，复制新的服务定义后重启容器。修改项目路径后也需重新生成。

## 更新或迁移

- 旧版部署先停止旧服务并取消开机启动。保留 `.tmp/`、网站和已填写的参数。升级前备份脚本，将原参数填回新版顶部，之后只需运行 `node index.js`。
- 程序齐全时可以用 `node index.js --offline` 跳过更新和公网 IP 查询。也可与 `--generate-only` 合用。未指定 `SERVER_IP` 时离线模式使用 `CERT_DOMAIN`。证书申请和隧道连接仍需联网。
- 单个子进程异常退出后，Node.js 会在约 3 秒后重启它。若反复启动失败，请核对配置、目录权限及端口占用情况。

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
| `FERRON_HTTP_PORT` | `8080` | 仅启用 Argo 时使用。回源地址为 `127.0.0.1`，与 HTTPS、Xray 的 TCP 端口互不相同。请用防火墙阻止外部访问。 |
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

Node.js 和 s6 均启动一个 Ferron 进程，通过 `-c` 加载完整的 `.tmp/ferron.kdl`。暂停或重启 `ferron` 会同时影响两个入口。

Ferron 2 的 `listen_ip` 作用于整个进程。仅启用 HTTP 时绑定 `127.0.0.1`。同时启用 HTTP 和 HTTPS 时，两个端口都监听所有网卡，HTTP 站点只匹配目标地址和来源均为 `127.0.0.1` 的请求。**请在防火墙阻止外部访问 HTTP 回源端口，容器不要发布该端口。**

| 入口 | 处理方式 |
| --- | --- |
| 公网 HTTPS | 只提供静态文件。启用 HTTPS 时 Ferron 才读取 Cloudflare DNS 令牌。 |
| 本机 HTTP | 提供相同的静态文件。仅 `XHTTP_PATH` 及其子路径由 Ferron 通过本机 HTTP/2 明文连接转发到 Xray。 |

Xray 的 XHTTP 入站只监听 `127.0.0.1`，并在 `streamSettings.sockopt.trustedXForwardedFor` 中配置 `X-Forwarded-For` 和 `CF-Connecting-IP`。Xray 26.11.9 根据这些头是否存在决定是否采用 `X-Forwarded-For` 的首个 IP。Ferron 默认会把 `X-Forwarded-For` 改写为与它连接的对端地址，因此 Xray 记录的地址可能仍为 `127.0.0.1`。

在 Cloudflare Tunnel 后台保留公网路由，配置全路径回源。cloudflared 必须与 Ferron 使用同一网络命名空间。客户端到 Cloudflare 仍使用 HTTPS。启动器使用固定隧道令牌，无法代替你修改 Cloudflare 后台已有的路由。

| Tunnel 设置 | 值 |
| --- | --- |
| Service | `http://127.0.0.1:<FERRON_HTTP_PORT>` |
| Origin Server Name、HTTP Host Header | 留空 |
| HTTP2 Origin | 关闭，使用 HTTP/1.1 回源 |

在 VPS 本机运行 `curl -i http://127.0.0.1:8080/` 检查首页，按需替换端口。

若需要生成 XHTTP 订阅，填入 `ARGO_DOMAIN` 即可，Ferron 不会为它申请证书。留空时双协议订阅仅包含 HY2，仅运行隧道时会移除旧的 `sub.txt`。手动配置客户端时仍使用公网隧道域名作为 SNI 和 Host。

Ferron 负责证书签发和续期，证书与私钥保存在 `.tmp/ferron-tls/`。sing-box 直接读取这两个文件。Node.js 启动时校验证书域名、有效期及私钥。s6 下的 `run` 等待证书和私钥文件就绪，再执行 sing-box 配置检查。首次签发等待期间，XHTTP 可独立运行。

## Linux 运行环境

sing-box 下载官方 `linux-amd64-musl` 或 `linux-arm64-musl` 包。Xray 和 cloudflared 使用对应架构的官方静态程序，Ferron 固定使用经过联测的官方 2.8.1 Linux musl 版。
启动器在执行前检查 ELF 架构和动态加载器。若某个程序需要动态 musl 加载器，系统必须提供对应架构的 musl 运行库。已有 glibc 版本会触发重新下载，无法获取兼容版本时停止启动。

每次联网启动时检查所需的 sing-box 和 Xray 正式版。下载时每隔约 15 秒显示进度，网络中断时自动重试一次。更新失败时复用兼容的本地版本。cloudflared 在本地缺失或不可用时下载，Ferron 锁定为 2.8.1。下载时校验 SHA-256，Ferron 使用内置摘要，其余使用 GitHub 发布元数据中的摘要。复用已有程序时只检查运行格式和版本，务必限制目录写权限。

下载的压缩包在内存中解压，只安装目标程序。下载和解压后的文件分别限制为 100 MiB。sing-box 解压使用系统 tar 和 gzip。程序通过版本检查后才会替换本地文件。

| 程序 | 本地可执行文件 |
| --- | --- |
| sing-box | `.tmp/sb` |
| cloudflared | `.tmp/cf` |
| Ferron 2.8.1 | `.tmp/fr` |
| Xray | `.tmp/xy` |

首次升级时，启动器自动将已启用程序的旧文件改为短文件名。若新旧文件同时存在，优先使用短文件名并保留旧文件。

请持久化证书存储，勿公开 `.tmp/` 或 `sub.txt`。订阅采用 Base64 编码，任何能读取它的人都能获得连接凭据。
