# Argo XHTTP + Hysteria2

在本目录运行 `npm start`。需要 Linux amd64/arm64、Node.js 18+、`tar` 和 `unzip`。
通过环境变量配置，也可修改 `index.js` 顶部的 `DEFAULTS`。环境变量优先，不要提交真实密钥。

| 设置 | 说明 |
| --- | --- |
| `CF_API_TOKEN` | 必填。Cloudflare API Token，需要所有相关域名的 Zone:Read 和 DNS:Edit 权限。 |
| `HY2_PORT` | Hysteria2 直连 UDP 端口，留空或 `0` 关闭。需要放行该 UDP 端口。 |
| `CERT_DOMAIN` | 启用 Hysteria2 时必填。使用 Cloudflare 托管的域名，直连解析应指向服务器且关闭 CDN 代理。 |
| `HY2_PASSWORD` | 直连密码，建议显式设置随机强密码；留空时按主机名派生。 |
| `SERVER_IP` | 直连订阅地址，留空自动查询，查询失败使用 `CERT_DOMAIN`。 |
| `ACME_EMAIL` | 可选的 Caddy ACME 联系邮箱。`ACME_DIRECTORY_URL` 对所有站点生效，默认使用 Let's Encrypt 正式环境。 |
| `ARGO_DOMAIN`、`ARGO_AUTH` | 固定隧道域名及令牌，必须成对设置；都留空关闭隧道。 |
| `UUID`、`XHTTP_PATH` | VLESS UUID v4 和 XHTTP 路径，默认按主机名派生 UUID，路径为 `/<UUID>-xhttp`。建议指定随机 UUID。 |
| `XHTTP_PORT` | Xray 本机 TCP 端口，默认 `8001`，不能与 Caddy 的 TCP 端口相同。 |
| `CADDY_HTTPS_PORT` | Caddy HTTPS TCP 端口，默认跟随 `HY2_PORT`，仅开启隧道时为 `443`。 |

至少开启一个协议。固定隧道的回源地址为 `https://127.0.0.1:<CADDY_HTTPS_PORT>`，
Origin Server Name 设为 `ARGO_DOMAIN`，开启 HTTP/2 回源。Caddy 将 XHTTP 请求转发给本机 Xray，
其余请求提供 `site/` 下的文件。

一个 Xray 进程提供两个入站。每次启动 Node.js 时查询 GitHub 上的 Xray 最新正式版。
版本相同则复用本地程序，首次安装或版本变化时下载对应架构的发布包，校验 SHA-256 和程序版本后替换。
更新失败时继续使用可执行的本地版本，没有可用版本时停止启动。
也可预先放置 `.tmp/xray`、带 Cloudflare DNS 模块的 `.tmp/caddy` 以及隧道所需的 `.tmp/cloudflared`。

Caddy 通过 Cloudflare DNS-01 申请和续期证书。请持久化 `.tmp/certificates/`。
Node.js 会核对 `CERT_DOMAIN`、证书有效期和私钥，将匹配的证书链和私钥同步到 `.tmp/hy2-tls/`。
首次签发期间，双协议模式先运行 XHTTP，证书就绪后重启一次 Xray 加入 Hysteria2。
仅开启 Hysteria2 时会等待证书就绪再启动 Xray。已有有效证书时直接启动。
续期后 Node.js 每分钟检查并同步，Xray 按自身周期热加载，通常在一小时内生效。
`.tmp/` 和 Base64 订阅 `sub.txt` 含敏感信息，请勿公开。

运行 `npm test` 需要本机安装 OpenSSL，用于生成临时测试证书。
