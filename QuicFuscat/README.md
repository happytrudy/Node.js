# QuicFuscat

参考 `Argo_XHTTP_HY2` 的 Node.js 托管方式，下载 QuicFuscate 官方 v0.6.1 服务器发行包及带 Cloudflare DNS 模块的 Caddy。运行 `npm start`，无需 npm 依赖。

## 必填参数

环境变量优先于 `index.js` 顶部的 `REQUIRED`。

| 变量 | 用途 |
| --- | --- |
| `CERT_DOMAIN` | Cloudflare 托管的具体域名，A 记录直连服务器，关闭 CDN 代理。 |
| `CF_API_TOKEN` | 对相关区域具有 Zone Read 和 DNS Edit 权限的令牌。 |
| `QUIC_PORT` | QuicFuscate UDP 监听端口，同时作为 Caddy HTTPS TCP 端口。 |

## 运行条件

需要 Linux amd64/arm64、glibc、Node.js 18+、`tar`、可用的 TUN 设备及 `CAP_NET_ADMIN`。防火墙与 NAT 由官方内核管理，系统需要可用的 iptables 或 nftables。低于 1024 的端口需要绑定权限。官方发行包为 glibc 构建，Alpine/musl 镜像不能直接运行。

QuicFuscate 默认采用 fail-closed 内存锁定，需要足够的 memlock 限额及相应权限。普通无 TUN、无网络管理权限的 Node.js 面板无法承载该协议。请在具备这些权限的专用主机或隔离容器内运行，容器网络需允许内核配置转发和 NAT。

启动器通过 `--no-drop-privileges` 保留面板启动身份，以便内核管理 TUN、持久化认证数据和重启。以 root 启动时内核也拥有 root 权限，请限制运行环境和目录访问。启动器不会安装 Docker、修改宿主机权限或关闭证书校验。

## 证书与客户端

Caddy 通过 DNS-01 自动申请、续期证书，只开启 HTTP/1.1 和 HTTP/2，UDP 端口交给 QuicFuscate。无需 ACME HTTP 入站端口。启动器每五秒检查证书域名、有效期和私钥匹配，使用原子符号链接发布完整证书对，证书更新时重启 QuicFuscate，现有连接需要重连。

首次启动自动生成管理密码，通过仅监听本机的管理 API 签发 QKey，输出私密 `client.json`。将整个 JSON 文件导入适配仓库中的 v2rayN 自定义配置，内核选择 `QuicFuscate`，前置 SOCKS 端口留空，以管理员权限运行客户端。

必须使用适配器生成的 `--url https://<CERT_DOMAIN>:<QUIC_PORT>/` 指定证书名称。v0.6.1 CLI 默认 URL 为 Cloudflare，QKey 中的 SNI 不会自动替代此参数。启动器保留官方签发的 QKey 原文作为认证凭据，适配器从 `remote` 生成 URL，不修改 QKey。

## 默认调优

两端使用 dynamic 模式及 `dynamic_wire_image = "performance"`、BBR3、自适应 FEC、部分恢复、每三源包一次流式修复周期、pacing、1280 TUN MTU、1232 UDP payload、200ms 初始 RTT 和 60 秒超时。轻量报文模式减少额外伪装开销，dynamic 保持 AES-128-GCM 数据面和自适应控制，两端必须匹配。客户端适配器自动生成相同的 TOML 配置。官方 v0.6.1 QKey 签发 API 不接受 performance 策略，因此这里签发 dynamic QKey。

这些默认值侧重丢包、高延迟和抖动线路，实际 FEC 冗余仍由内核自适应控制。更积极的修复会增加流量，无法保证所有网络环境提速，UDP 被完全阻断时无法建立隧道。

## 数据与验证

持久化 `.tmp/` 与 `client.json`。目录中包含证书、私钥、管理密码、QKey 注册表和内核，不可公开或提交。管理 API 固定使用本机 TCP 19090，协议端口为 19090 时改用 19091。修改域名或端口后会自动重新签发 `client.json`，请重新导入客户端。

运行 `npm test` 验证配置、发行包选择及证书处理，需要 OpenSSL。设置 `QF_TEST_BIN` 和 `CADDY_TEST_BIN` 可额外验证真实官方程序接受生成的配置。

发行版本固定为已核对源码的 v0.6.1，首次下载核验 GitHub API 提供的 SHA-256。Caddy 来自官方模块下载接口，走 HTTPS 并验证 Cloudflare 模块，其接口未提供独立校验清单。已有本地程序属于可信部署文件，不会在每次启动重新下载。
