# Argo_XHTTP_HY2

在本目录运行 `npm start`。需要 Linux amd64/arm64 和 Node.js 18+。安装或更新 sing-box 需要支持 gzip 的 `tar`。
环境变量优先于 `index.js` 顶部的 `REQUIRED` 和 `OPTIONAL`。不要提交真实令牌或密码。
迁移时请更新启动目录，并保留原目录的 `.tmp/certificates/`。

## 必填配置

所有模式都要填写 `CF_API_TOKEN`。再选择至少一组协议，双协议部署填写全部五项。

| 适用范围 | 变量 | 说明 |
| --- | --- | --- |
| 所有模式 | `CF_API_TOKEN` | Cloudflare DNS-01 令牌，需对相关区域有 Zone:Read 和 DNS:Edit 权限。 |
| Hysteria2 | `HY2_PORT` | 直连 UDP 端口，需放行。留空或设为 `0` 关闭 HY2。 |
| Hysteria2 | `CERT_DOMAIN` | Cloudflare 托管的具体域名，直连解析指向服务器并关闭 CDN 代理。 |
| Argo XHTTP | `ARGO_DOMAIN` | 固定隧道域名。与 `ARGO_AUTH` 一起留空可关闭隧道。 |
| Argo XHTTP | `ARGO_AUTH` | 对应的 Cloudflare Tunnel 令牌。 |

## 可选配置

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HY2_PASSWORD` | 按主机名派生 | 建议显式设置随机强密码。 |
| `SERVER_IP` | 自动查询，失败时用 `CERT_DOMAIN` | HY2 客户端连接地址，支持 IPv4、IPv6 或域名。 |
| `HY2_UP_MBPS` | `1000` | 客户端 Brutal 上传速率，正整数 Mbps。 |
| `HY2_DOWN_MBPS` | `1000` | 客户端 Brutal 下载速率，正整数 Mbps。 |
| `ACME_EMAIL` | 留空 | Caddy 申请证书的联系邮箱。 |
| `ACME_DIRECTORY_URL` | `https://acme-v02.api.letsencrypt.org/directory` | 所有站点的 ACME 服务地址。 |
| `CADDY_HTTPS_PORT` | 跟随 HY2 端口，仅隧道时为 `443` | Caddy 的 TCP 端口，可与 HY2 的 UDP 端口同号。 |
| `SITE_ROOT` | `site` | Caddy 和 HY2 共用的公开静态目录，仅放可公开的文件。 |
| `ARGO_PROTOCOL` | `quic` | 隧道传输协议，当前仅支持 QUIC。 |
| `ARGO_CONNECTIONS` | `1` | 隧道连接数，范围 1–4。 |
| `UUID` | 按主机名派生 | 建议显式设置随机 UUID v4。 |
| `XHTTP_PORT` | `8001` | Xray 本机 TCP 端口，不能与 Caddy 的 TCP 端口相同。 |
| `XHTTP_PATH` | `/<UUID>-xhttp` | XHTTP 路径。 |
| `CFIP` | `www.teamviewer.com` | XHTTP 订阅连接地址。 |
| `CFPORT` | `443` | XHTTP 订阅连接端口。 |

## HY2 客户端

启动后将 `.tmp/hy2-client.json` 的 `outbounds` 项合并到 sing-box 1.14+ 客户端，并让流量走 `hy2-out`。
该文件只包含出站配置。通用 Base64 订阅 `sub.txt` 保留原有链接，导入链接的客户端可能使用自己的握手和拥塞控制默认值。

- sing-box 使用内置 Chrome QUIC 握手模拟（`disable_chrome_parrot: false`），以减少握手指纹特征。该功能在客户端生效，使用 ECDSA 或 RSA 证书。
- 客户端同时设置上下行带宽以启用 Hysteria Brutal，服务端接受客户端带宽。请按实际可用速率调整，过高可能增加丢包和延迟。
- 未通过认证的 HTTP/3 请求由 sing-box 提供与 Caddy 相同的静态站点。Caddy 仅监听 HTTP/1.1 和 HTTP/2，避免占用 HY2 的 UDP 端口。

## 回源、续期和更新

固定隧道回源地址设为 `https://127.0.0.1:<CADDY_HTTPS_PORT>`，Origin Server Name 设为 `ARGO_DOMAIN`，开启 HTTP/2 回源。
Caddy 将 XHTTP 路径转发给本机 Xray，其余请求提供静态文件。

Caddy 统一申请和续期证书。Node.js 校验域名、有效期和私钥后，将完整证书对原子切换到 `.tmp/hy2-tls/`。
首次签发期间每 5 秒检查一次，证书就绪后启动 sing-box。XHTTP 可独立运行。
之后每分钟检查，证书变化时先执行 `.tmp/sb check`，通过后只向 sing-box 发送 `SIGHUP`。重载时现有 HY2 连接可能需要重连。

## Linux 运行环境

sing-box 下载官方 `linux-amd64-musl` 或 `linux-arm64-musl` 包。Xray 和 cloudflared 使用对应架构的官方静态程序，Caddy 通过官方下载接口直接获取包含 Cloudflare DNS 模块的静态构建。
脚本在执行前检查四个程序的 ELF 架构和动态加载器，只接受静态构建或系统已提供相应加载器的 musl 构建。已有 glibc 版本会触发重新下载，无法获取兼容版本时停止启动。
下载文件先保存在内存中。脚本校验压缩包的 SHA-256 后，通过 `tar` 的标准输入和输出提取 sing-box，通过 Node.js 内置的 zlib 提取 Xray，无需 `unzip`。Caddy 和 cloudflared 直接下载单个二进制文件。下载和解压后的单个程序各限 100 MiB。安装时需为压缩包、程序和解压缓冲区预留内存。

脚本在内存里检查 ELF 后，只将短名程序写入 `.tmp/` 下的私有临时目录。程序版本或模块校验通过后，原子替换到下表路径，再从该路径启动服务。压缩包和其他归档内容不会写入磁盘。

启动时只检查已启用协议所需内核的 GitHub 正式版，校验 sing-box 和 Xray 下载包的 SHA-256 和程序版本，更新失败时复用兼容的本地版本。
下载、校验、启动和自动重启均使用以下本地文件名，也可以按此名称预置程序。

| 程序 | 本地可执行文件 |
| --- | --- |
| sing-box | `.tmp/sb` |
| cloudflared | `.tmp/cf` |
| Caddy（含 Cloudflare DNS 模块） | `.tmp/cd` |
| Xray | `.tmp/xy` |

首次升级时，脚本自动将已启用程序的旧文件改为短文件名。若新旧文件同时存在，优先使用短文件名并保留旧文件。配置文件名和证书目录保持不变。

请持久化证书存储，勿公开 `.tmp/` 或 `sub.txt`。运行 `npm test` 需要 OpenSSL。
