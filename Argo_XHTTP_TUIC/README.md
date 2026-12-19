# Argo_XHTTP_TUIC

在 Linux 上用 Node.js 18+ 启动。运行环境需要 `tar` 和 `unzip`，无需安装 npm 依赖。可以只启用一组协议，也可以同时启用两组。

## 必填参数

在 `index.js` 顶部填写 `REQUIRED`，或在部署面板中设置同名环境变量。环境变量优先。请勿提交真实令牌和密码。

| 启用范围 | 参数 | 配置方法 |
| --- | --- | --- |
| TUIC | `CF_API_TOKEN` | 用于 Ferron 的 DNS-01 验证。令牌对所用域名所属区域需有 Zone:Read 和 DNS:Edit 权限。 |
| TUIC | `TUIC_PORT` | 放行此 UDP 端口。留空或设为 0 关闭 TUIC。 |
| TUIC | `CERT_DOMAIN` | 直连域名，解析指向服务器，关闭 Cloudflare 代理。 |
| Argo | `ARGO_DOMAIN` | 固定隧道的公开域名。 |
| Argo | `ARGO_AUTH` | 固定隧道运行令牌。与 `ARGO_DOMAIN` 同时留空关闭 Argo。 |

单独使用 Argo 只需填写 `ARGO_DOMAIN` 和 `ARGO_AUTH`。双协议部署请使用两个不同域名，分别用于直连和隧道。

## Argo HTTP 回源

```text
XHTTP 客户端 ── HTTP/3 (UDP 443) ── Cloudflare 边缘
                                      │ Cloudflare Tunnel
                                  cloudflared
                                      │ HTTP
                              Ferron 127.0.0.1:8080
                              ├─ XHTTP_PATH 及其子路径 → Shoes 127.0.0.1:8001
                              └─ 其他路径 → SITE_ROOT
```

1. 在 Cloudflare 为 `ARGO_DOMAIN` 开启 HTTP/3，客户端需支持 XHTTP over HTTP/3 并可访问边缘 UDP 443。
2. 编辑已有隧道的公开主机名。服务类型选 **HTTP**，URL 填 `127.0.0.1:8080`，路径留空，关闭 HTTP/2 Origin。清除之前的 Origin Server Name 和 HTTP Host Header 覆盖值。修改 `FERRON_HTTP_PORT` 后需要同步更新这条路由。隧道令牌不会自动更新控制台中的回源地址。
3. 运行或重启脚本，再导入新生成的 `sub.txt`。确认 VLESS 节点的 ALPN 为 `h3`，路径和 UUID 与新订阅一致。已有部署请保留 `.tmp/identity.json` 或显式填写原凭据。

```sh
cd Argo_XHTTP_TUIC
node index.js
```

HTTP 入口和 Shoes 都只监听 `127.0.0.1`，无需放行这两个端口。Ferron 使用明文 HTTP/2（h2c）向 Shoes 转发原始路径，保留 XHTTP 的会话 ID 和序号。浏览器直接打开 XHTTP 路径可能返回 400 或 404。脚本会用 OPTIONS 请求进行本机自检，失败时每 15 秒重试，状态变化时打印结果。

- `Shoes` 未显示 `OK` 时检查后端启动日志和 `XHTTP_PORT` 是否被占用。
- 仅 `Ferron HTTP` 失败时检查 `FERRON_HTTP_PORT` 和配置文件 `.tmp/ferron-http.kdl`。
- 两项均为 `OK` 只代表本机路径正常。若客户端仍显示 `-1`，检查隧道服务是否仍指向旧的 HTTPS 端口，并核对客户端订阅及 UDP 可达性。

## TUIC 与 HTTPS 网站

启用 TUIC 时，脚本用同一个 Ferron 程序启动独立的 HTTPS 实例。它只为 `CERT_DOMAIN` 提供静态网站和 DNS-01 证书管理。HTTPS 的 TCP 端口默认与 TUIC 的 UDP 端口同号。若无低端口绑定权限，可修改 `FERRON_HTTPS_PORT`。三个 TCP 端口不能重复。

首次签发期间，iWay 等待 Ferron 导出匹配域名的有效证书和私钥，通过 `--check` 后启动。续期由 Ferron 处理，iWay 每 60 秒检查证书变化。Argo HTTP 回源无需等待签发。订阅文件 `sub.txt` 可直接解码，请将其视为密码。

## 可选参数与弱网调优

`index.js` 顶部的 `OPTIONAL` 列出了全部可选项和逐项注释。默认值针对丢包、延迟波动和间歇性断流，实际表现取决于两端网络和客户端支持。

- Argo 使用 `auto` 和 4 条冗余连接，允许 QUIC 不可用时切换到 HTTP/2。若 UDP 间歇性丢包严重，可设置 `ARGO_PROTOCOL=http2`。低内存实例可将 `ARGO_CONNECTIONS` 调至 2。
- XHTTP 订阅使用 HTTP/3，默认采用 `packet-up`。会话建立超时 90 秒，上传无进展超时 300 秒。Shoes 的应用层总缓冲上限为 64 MiB，单会话最多 16 MiB。此限制不包含进程本身和网络栈的内存。
- iWay 使用该版本内置的 BBR 控制器，握手、认证和目标 TCP 连接超时均为 20 秒，UDP 会话空闲超时 90 秒。订阅默认请求可靠的 QUIC 流转发 UDP，实时通话和游戏可设置 `TUIC_UDP_MODE=native`，降低丢包时的重传等待。部分客户端需要手动选择拥塞控制和 UDP 转发模式。
- 默认生成随机 UUID 和 TUIC 密码。持久化 `.tmp/` 以保留凭据和 ACME 缓存。只允许 `SITE_ROOT` 存放公开文件，避免链接到项目目录或私有数据。

## Release 来源与校验

脚本按启用的协议从各自 GitHub Release 下载程序。固定版本和校验值在 `index.js` 的 `RELEASES` 中。启动时校验本地程序的 SHA-256，缺失或不匹配时重新下载。压缩包在解压前后分别校验，下载失败最多尝试三次。

| 项目 | Release | Linux 构建 |
| --- | --- | --- |
| cfal/shoes | v0.3.8 | x64、ARM64 musl |
| iwayproxy/iway | v4.1.5 | 仅 x64 musl。上游该标签中的程序自报版本为 4.2.2。 |
| ferronweb/ferron | 2.8.1 | x64、ARM64 musl |
| cloudflare/cloudflared | 2026.12.2 | 官方 x64、ARM64 静态 Go 程序，无独立 musl 命名包，无动态 libc 依赖。 |

ARM64 仅支持 Argo XHTTP。脚本不会回退到 GNU 构建。升级时需同步修改 Release 地址和校验值。

在此目录运行 `npm test` 需要 OpenSSL。测试使用临时证书，并在本地已有程序时校验相应配置、命令行参数和 Ferron DNS 模块，不连接 Cloudflare。
