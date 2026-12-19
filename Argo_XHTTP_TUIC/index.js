"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const { pipeline } = require("node:stream/promises");
const { setTimeout: sleep } = require("node:timers/promises");
const { spawn, execFileSync } = require("node:child_process");

// 必填参数。环境变量优先。两组协议至少启用一组，双协议填齐五项。
const REQUIRED = {
  // TUIC 必填。Ferron 用于 DNS-01 的 Cloudflare 令牌，需相关区域的 Zone:Read 和 DNS:Edit。
  CF_API_TOKEN: "",
  // TUIC 必填。服务器开放的 UDP 端口，留空或 0 关闭 TUIC。
  TUIC_PORT: "",
  // TUIC 必填。直连域名，DNS 指向服务器，关闭 Cloudflare 代理。
  CERT_DOMAIN: "",
  // Argo 必填。固定隧道的公开域名，与 ARGO_AUTH 同时留空可关闭 XHTTP。
  ARGO_DOMAIN: "",
  // Argo 必填。Cloudflare Tunnel 的运行令牌，与 DNS 令牌不同。
  ARGO_AUTH: "",
};

// 非必填参数。留空使用默认值。自动生成的凭据保存在 .tmp/identity.json。
const OPTIONAL = {
  // VLESS 与 TUIC 共用的 UUID v4，留空随机生成。
  UUID: "",
  // TUIC v5 密码，留空生成 32 位随机字符串。
  TUIC_PASSWORD: "",
  // TUIC 客户端直连地址，可填 IP 或域名，默认使用 CERT_DOMAIN，避免依赖公网 IP 查询服务。
  SERVER_IP: "",
  // TUIC 握手、认证和目标 TCP 连接的超时秒数，给高延迟与重传留出时间。
  TUIC_TIMEOUT: "20",
  // TUIC UDP 会话空闲超时秒数，减少短暂断流造成的会话重建。
  TUIC_SESSION_TIMEOUT: "90",
  // TUIC 客户端 UDP 转发模式。quic 使用可靠流，实时语音或游戏可改为 native 降低等待。
  TUIC_UDP_MODE: "quic",

  // 隧道协议 auto、quic 或 http2。auto 允许 UDP 不可用时回退到 HTTP/2。
  ARGO_PROTOCOL: "auto",
  // 隧道冗余连接数 1–4，默认 4，低内存机器可降至 2。
  ARGO_CONNECTIONS: "4",
  // 隧道连接重试次数 1–30，短时波动先由 cloudflared 内部处理。
  ARGO_RETRIES: "8",
  // Shoes 仅监听本机的 TCP 端口，不能与 Ferron 的 HTTP 或 HTTPS 端口相同。
  XHTTP_PORT: "8001",
  // XHTTP 请求路径，默认 /<UUID>-xhttp，可填写 /api/data 等固定路径。
  XHTTP_PATH: "",
  // XHTTP 客户端模式，默认 packet-up 分段上传，也支持 auto 和 stream-up。
  XHTTP_MODE: "packet-up",
  // 设为 1 时记录 Ferron 回源的路由、时间、方法和状态码，排障结束后改回 0。
  XHTTP_TRACE: "0",
  // XHTTP 会话建立超时秒数，允许上下行在弱网中错峰到达。
  XHTTP_SETUP_TIMEOUT: "90",
  // XHTTP 上传无进展超时秒数，持续有数据传输时会重置。
  XHTTP_PACKET_TIMEOUT: "300",
  // Shoes 所有会话的应用层缓冲上限，单位 MiB，不含底层网络缓冲。
  XHTTP_BUFFER_MB: "64",
  // XHTTP 客户端连接的 Cloudflare 地址，默认 ARGO_DOMAIN，也可填指定 IP 或域名。
  CFIP: "",
  // XHTTP 客户端连接 Cloudflare 边缘的 HTTP/3 端口，默认 UDP 443。
  CFPORT: "443",

  // Argo 的 Ferron HTTP 回源端口，仅监听 127.0.0.1，隧道服务地址默认 http://127.0.0.1:8080。
  FERRON_HTTP_PORT: "8080",
  // TUIC 直连域名的 Ferron HTTPS TCP 端口，默认跟随 TUIC_PORT。
  FERRON_HTTPS_PORT: "",
  // ACME 联系邮箱，可留空。
  ACME_EMAIL: "",
  // ACME 服务地址，默认使用 Let's Encrypt 正式环境。
  ACME_DIRECTORY_URL: "https://acme-v02.api.letsencrypt.org/directory",
  // 公开静态目录，相对路径以 index.js 所在目录为准。只放允许公开的文件。
  SITE_ROOT: "site",
};

const DATA = path.join(__dirname, ".tmp");
const privateFile = (name) => path.join(DATA, name);
const quote = JSON.stringify;

function writePrivate(file, content) {
  const temp = `${file}.${process.pid}.part`;
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function randomIdentity() {
  return { uuid: crypto.randomUUID(), password: crypto.randomBytes(24).toString("base64url") };
}

function loadIdentity(file) {
  if (fs.existsSync(file)) {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof data?.uuid !== "string" || !data.uuid || typeof data.password !== "string" || !data.password) throw new Error("identity.json 不完整，请检查持久化目录");
    return data;
  }
  const data = randomIdentity();
  writePrivate(file, quote(data) + "\n");
  return data;
}

function hostname(raw, name, allowIP = false) {
  const host = raw.toLowerCase();
  if (allowIP && !host.includes("%") && /^\[.*\]$/.test(host) && net.isIPv6(host.slice(1, -1))) return host.slice(1, -1);
  if (allowIP && net.isIP(host) && !host.includes("%")) return host;
  if (host.length > 253 || !host.includes(".") || /^[\d.]+$/.test(host) ||
      host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error(`${name} 需要有效域名${allowIP ? "或 IP 地址" : ""}`);
  }
  return host;
}

function buildConfig(env, identity = randomIdentity(), dir = DATA) {
  const value = key => String(env[key] ?? "").trim() || OPTIONAL[key] || "";
  function number(key, min = 1, max = 65535) {
    const raw = value(key);
    if (!/^\d+$/.test(raw) || +raw < min || +raw > max) throw new Error(`${key} 应为 ${min}–${max} 的整数`);
    return Number(raw);
  }
  function choice(key, choices) {
    const v = value(key).toLowerCase();
    if (!choices.includes(v)) throw new Error(`${key} 仅支持 ${choices.join("、")}`);
    return v;
  }
  const tuic = !!value("TUIC_PORT") && value("TUIC_PORT") !== "0";
  const argo = !!value("ARGO_DOMAIN");
  if (argo !== !!value("ARGO_AUTH")) throw new Error("ARGO_DOMAIN 与 ARGO_AUTH 必须同时填写");
  if (!tuic && !argo) throw new Error("至少启用 TUIC_PORT 或 ARGO_DOMAIN 与 ARGO_AUTH");
  if (tuic && !value("CF_API_TOKEN")) throw new Error("Ferron DNS-01 需要 CF_API_TOKEN");
  const uuid = (value("UUID") || identity.uuid).toLowerCase();
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(uuid)) {
    throw new Error("UUID 必须是 UUID v4");
  }
  const site = path.resolve(__dirname, value("SITE_ROOT"));
  if (/[{}\x00-\x1f]/.test(site + dir)) throw new Error("SITE_ROOT 或项目路径包含不支持的字符");
  const config = { uuid, site, dir };
  if (tuic) {
    const email = value("ACME_EMAIL");
    if (email && !/^[^\s@{}"]+@[^\s@{}"]+$/.test(email)) throw new Error("ACME_EMAIL 格式错误");
    const directory = value("ACME_DIRECTORY_URL");
    if (!/^https:\/\/[^{}\s"]+$/i.test(directory) || !validUrl(directory)) {
      throw new Error("ACME_DIRECTORY_URL 需要有效的 HTTPS 地址");
    }
    config.email = email;
    config.directory = directory;
    const domain = hostname(value("CERT_DOMAIN"), "CERT_DOMAIN");
    const password = value("TUIC_PASSWORD") || identity.password;
    if (/[\x00-\x1f\x7f]/.test(password)) throw new Error("TUIC_PASSWORD 不能含控制字符");
    config.tuic = {
      domain, port: number("TUIC_PORT"), password,
      host: hostname(value("SERVER_IP") || domain, "SERVER_IP", true),
      timeout: number("TUIC_TIMEOUT", 1, 120), session: number("TUIC_SESSION_TIMEOUT", 10, 3600),
      udpMode: choice("TUIC_UDP_MODE", ["quic", "native"]),
      cert: path.join(dir, domain + ".crt"), key: path.join(dir, domain + ".key"),
    };
    config.httpsPort = value("FERRON_HTTPS_PORT") ? number("FERRON_HTTPS_PORT") : config.tuic.port;
  }
  if (argo) {
    const domain = hostname(value("ARGO_DOMAIN"), "ARGO_DOMAIN");
    const route = (value("XHTTP_PATH") || `/${uuid}-xhttp`).replace(/\/$/, "");
    if (!/^\/[a-zA-Z0-9._~/-]+$/.test(route) || route.slice(1).split("/").some(s => !s || s === "." || s === "..")) {
      throw new Error("XHTTP_PATH 需要有效的非根路径，例如 /api/data");
    }
    config.httpPort = number("FERRON_HTTP_PORT");
    config.argo = {
      domain, route, port: number("XHTTP_PORT"),
      host: hostname(value("CFIP") || domain, "CFIP", true), edgePort: number("CFPORT"),
      protocol: choice("ARGO_PROTOCOL", ["auto", "quic", "http2"]),
      connections: number("ARGO_CONNECTIONS", 1, 4), retries: number("ARGO_RETRIES", 1, 30),
      mode: choice("XHTTP_MODE", ["auto", "packet-up", "stream-up"]),
      trace: choice("XHTTP_TRACE", ["0", "1"]) === "1",
      setup: number("XHTTP_SETUP_TIMEOUT", 5, 600), packet: number("XHTTP_PACKET_TIMEOUT", 10, 1800),
      buffer: number("XHTTP_BUFFER_MB", 8, 2048) * 1024 * 1024,
    };
    if (config.httpPort === config.argo.port) throw new Error("FERRON_HTTP_PORT 不能与 XHTTP_PORT 相同");
    if (config.httpPort === config.httpsPort) throw new Error("FERRON_HTTP_PORT 不能与 FERRON_HTTPS_PORT 相同");
    if (config.argo.port === config.httpsPort) throw new Error("XHTTP_PORT 不能与 FERRON_HTTPS_PORT 相同");
  }
  return config;
}

function validUrl(raw) {
  try { return new URL(raw).protocol === "https:"; } catch { return false; }
}

// 固定经过联调的官方 Release，分别校验压缩包与解压后的程序。cloudflared 为无 libc 依赖的静态 Go 程序。
const RELEASES = {
  shoes: {
    x64: {
      url: "https://github.com/cfal/shoes/releases/download/v0.3.8/shoes-x86_64-unknown-linux-musl.tar.gz",
      archive: "83a31e39a622b0a28d74b8c73488bb8aa42b1758251b355685f65c80f484e5a6",
      binary: "e075705f17f9fb553d1304a727c8f0aeabc9f810d29be778105cba7e53573eda",
    },
    arm64: {
      url: "https://github.com/cfal/shoes/releases/download/v0.3.8/shoes-aarch64-unknown-linux-musl.tar.gz",
      archive: "e394e1f447102935a286ab8616970f762a9cd53ee816033e0e151cb7788aca55",
      binary: "3b5a6c7c6a89dded7b4aed52d0f4250615ff5a6f233e397c890fab617f877b42",
    },
  },
  iway: {
    x64: {
      url: "https://github.com/iwayproxy/iway/releases/download/v4.1.5/iway-x86_64-unknown-linux-musl-v4.1.5.tar.gz",
      archive: "888d550830d3338445dafad3a08e69ae21d4e0c7dadee0adc20658a92d8de291",
      binary: "a5afd2796ae7ceb1c6222b20341ec9aa1f2b2e4ffc4d0401b7af9f785d19a698",
    },
  },
  ferron: {
    x64: {
      url: "https://github.com/ferronweb/ferron/releases/download/2.8.1/ferron-2.8.1-x86_64-unknown-linux-musl.zip",
      archive: "22e766aaa445708b4a8c0853938c769dc984e97b67575fecacc24a716033ecc2",
      binary: "4021cd5ff50d9d39823d42182b99450dc5521e3fbbc7c8bae7aeb64b94ebaf80",
    },
    arm64: {
      url: "https://github.com/ferronweb/ferron/releases/download/2.8.1/ferron-2.8.1-aarch64-unknown-linux-musl.zip",
      archive: "7c8098452f0dda19615e1b3a9de84e2c25e2ec5508663463937329a25ff751da",
      binary: "f023bea426d49a43eb4d967904a5f57785a4aebbcf5a66d62a3681bb302d9388",
    },
  },
  cloudflared: {
    x64: {
      url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64",
      binary: "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
    },
    arm64: {
      url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-arm64",
      binary: "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947",
    },
  },
};

function selectedReleases({ argo, tuic }, arch = process.arch) {
  const names = ["ferron"];
  if (argo) names.push("shoes", "cloudflared");
  if (tuic) names.push("iway");
  return names.map(name => {
    const release = RELEASES[name][arch];
    if (!release) throw new Error(`${name} 没有适用于 Linux ${arch} 的 musl Release，请使用 Linux x64`);
    return { name, ...release };
  });
}

async function sha256(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function download(url, target, sha256, remaining = 8) {
  const response = await new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "Argo_XHTTP_TUIC" } }, resolve);
    request.on("error", reject);
    request.setTimeout(60000, () => request.destroy(new Error("下载超时")));
  });
  if (response.statusCode !== 200) {
    response.resume();
    if (remaining && [301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      const next = new URL(response.headers.location, url);
      if (next.protocol === "https:") return download(next, target, sha256, remaining - 1);
    }
    throw new Error(`${path.basename(target)} 下载失败：HTTP ${response.statusCode}`);
  }
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  response.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 100 * 1024 * 1024) response.destroy(new Error("下载超过 100 MiB"));
    hash.update(chunk);
  });
  const temp = `${target}.part`;
  try {
    await pipeline(response, fs.createWriteStream(temp, { mode: 0o700 }));
    if (sha256 && hash.digest("hex") !== sha256) throw new Error(`${path.basename(target)} SHA-256 校验失败`);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function install({ name, url, archive, binary }, dir = DATA) {
  const bin = path.join(dir, name);
  if (fs.existsSync(bin) && fs.lstatSync(bin).isFile() && await sha256(bin) === binary) {
    fs.chmodSync(bin, 0o700);
    return;
  }
  const temp = fs.mkdtempSync(path.join(dir, name + "-"));
  const candidate = path.join(temp, name);
  const file = archive ? path.join(temp, "package") : candidate;
  try {
    console.log(`[下载] ${url}`);
    for (let attempt = 1; ; attempt++) {
      try {
        await download(url, file, archive || binary);
        break;
      } catch (error) {
        if (attempt >= 3) throw new Error(`${name} 下载失败：${error.message}`);
        console.warn(`[${name}] ${error.message}，稍后重试`);
        await sleep(2000 * attempt);
      }
    }
    if (archive) {
      const zip = url.endsWith(".zip");
      const args = zip ? ["-p", file, name] : ["-xzOf", file, name];
      const fd = fs.openSync(candidate, "wx", 0o700);
      try {
        execFileSync(zip ? "unzip" : "tar", args, {
          timeout: 60000, stdio: ["ignore", fd, "pipe"], env: { PATH: process.env.PATH },
        });
      } finally {
        fs.closeSync(fd);
      }
      if (await sha256(candidate) !== binary) throw new Error(`${name} 解压后 SHA-256 校验失败`);
    }
    fs.chmodSync(candidate, 0o700);
    fs.renameSync(candidate, bin);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function buildShoes({ argo: a, uuid }) {
  return [{
    address: `127.0.0.1:${a.port}`,
    protocol: {
      type: "xhttp", path: a.route, mode: "auto",
      limits: {
        setup_timeout_secs: a.setup, packet_timeout_secs: a.packet,
        max_buffered_bytes: a.buffer, max_session_buffered_bytes: Math.min(a.buffer / 2, 16 * 1024 * 1024),
        h2_stream_window_bytes: 4 * 1024 * 1024,
        h2_connection_window_bytes: Math.min(a.buffer, 16 * 1024 * 1024),
      },
      protocol: { type: "vless", user_id: uuid },
    },
  }];
}

function buildIway({ tuic: t, uuid }) {
  // 此 Release 的服务端内置 BBR，拥塞控制无需额外的 TOML 字段。
  return `[tuic]
enabled = true
server_addr = "[::]:${t.port}"
cert_path = ${quote(t.cert)}
key_path = ${quote(t.key)}

[[tuic.users]]
uuid = ${quote(uuid)}
password = ${quote(t.password)}

[udp_session]
session_timeout = ${t.session}
socket_timeout = ${Math.min(t.timeout, t.session)}

[runtime]
tcp_connect_timeout = ${t.timeout}
tls_handshake_timeout = ${t.timeout}
auth_timeout = ${t.timeout}

[security]
cert_check_interval_secs = 60
block_private_outbound = true
`;
}

// Ferron 2 的 listen_ip 对整个进程生效，两个实例分别绑定回环 HTTP 和公网 HTTPS。
function buildFerronHttp({ httpPort, site, argo }) {
  // 默认路径包含 UUID，访问日志不输出 URI、请求头或客户端地址。
  const accessLog = (route, indent) => argo.trace
    ? `\n${indent}log_stdout #true\n${indent}log_format "[Ferron ${route}] {timestamp} {method} {status_code}"`
    : "";
  return `globals {
  listen_ip "127.0.0.1"
  default_http_port ${httpPort}
  default_https_port #null
  error_log_stderr #true
  protocols "h1" "h2"
  h2_initial_window_size 4194304
  buffer_request #null
  buffer_response #null
  timeout ${(argo.setup + argo.packet) * 1000}
}
* {
  auto_tls #false
  root ${quote(site)}${accessLog("site", "  ")}
  location ${quote(argo.route)} remove_base=#false {${accessLog("xhttp", "    ")}
    proxy "http://127.0.0.1:${argo.port}"
    proxy_http2_only #true
    proxy_keepalive #true
  }
}
`;
}

function buildFerronHttps({ httpsPort, site, dir, email, directory, tuic }) {
  return [
    "globals {",
    "  error_log_stderr #true",
    "  default_http_port #null",
    `  default_https_port ${httpsPort}`,
    '  protocols "h1" "h2"',
    "}",
    `${quote(tuic.domain)} {`,
    `  root ${quote(site)}`,
    "  auto_tls #true",
    `  auto_tls_cache ${quote(path.join(dir, "acme"))}`,
    `  auto_tls_directory ${quote(directory)}`,
    '  auto_tls_challenge "dns-01" provider="cloudflare" api_key="{env:CF_API_TOKEN}"',
    ...(email ? [`  auto_tls_contact ${quote(email)}`] : []),
    `  auto_tls_save_data ${quote(tuic.cert)} ${quote(tuic.key)}`,
    "}",
    "",
  ].join("\n");
}

function buildLinks({ uuid, tuic: t, argo: a }) {
  const uriHost = host => net.isIPv6(host) ? `[${host}]` : host;
  const links = [];
  if (t) {
    const query = new URLSearchParams({
      sni: t.domain, alpn: "h3", congestion_control: "bbr", udp_relay_mode: t.udpMode, allow_insecure: "0",
    });
    links.push(`tuic://${uuid}:${encodeURIComponent(t.password)}@${uriHost(t.host)}:${t.port}?${query}#TUIC-iWay`);
  }
  if (a) {
    const query = new URLSearchParams({
      encryption: "none", security: "tls", alpn: "h3", sni: a.domain, fp: "chrome",
      type: "xhttp", mode: a.mode, host: a.domain, path: a.route,
    });
    links.push(`vless://${uuid}@${uriHost(a.host)}:${a.edgePort}?${query}#Argo-XHTTP-Shoes`);
  }
  return links;
}

function tunnelArgs(a) {
  return [
    "tunnel", "--no-autoupdate", "--protocol", a.protocol, "--ha-connections", String(a.connections),
    "--retries", String(a.retries), "--grace-period", "5s", "run",
  ];
}

// Shoes 对普通 GET 可能返回 400/404。用带末尾斜杠的 OPTIONS 区分 XHTTP 和静态站点。
function probeXhttp(argo, port) {
  const origin = `https://${argo.domain}`;
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1", port,
      method: "OPTIONS", path: argo.route + "/", agent: false,
      headers: { Host: argo.domain, Origin: origin, "Access-Control-Request-Method": "POST" },
      signal: AbortSignal.timeout(5000),
    }, response => {
      response.resume();
      const ok = response.statusCode === 200 &&
        response.headers["access-control-allow-origin"] === origin &&
        response.headers["access-control-allow-methods"] === "POST";
      resolve(ok ? "OK" : `HTTP ${response.statusCode}（未收到 Shoes 预检响应）`);
    });
    request.once("error", reject);
    request.end();
  }).catch(error => error.code || "请求失败");
}

function checkXhttpOrigin(manager, { argo, httpPort }) {
  let last = "";
  async function checkOnce() {
    const [backend, origin] = await Promise.all([probeXhttp(argo, argo.port), probeXhttp(argo, httpPort)]);
    const line = `[XHTTP 自检] Shoes :${argo.port} ${backend}，Ferron HTTP :${httpPort} ${origin}`;
    if (last !== line) console.log(line);
    last = line;
    if (backend !== "OK" || origin !== "OK") manager.later(checkOnce, 15000);
  }
  manager.later(checkOnce, 2000);
}

function certificateReady(t, now = Date.now()) {
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(t.cert));
    return Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo) &&
      !!cert.checkHost(t.domain) && cert.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(t.key)));
  } catch (error) {
    // Ferron 签发或续期时会先后写入两个文件，等待下一次检查。
    if (error.code === "EACCES" || error.code === "EPERM") throw error;
    return false;
  }
}

function checkSite(site) {
  const root = fs.realpathSync(site);
  const data = fs.realpathSync(DATA);
  const contains = (parent, file) => file === parent || file.startsWith(parent + path.sep);
  if (!fs.statSync(root).isDirectory() || root === "/" || contains(root, data) || contains(data, root) ||
      contains(root, fs.realpathSync(__dirname))) {
    throw new Error("SITE_ROOT 必须是独立的公开目录，不能包含项目、订阅或运行数据");
  }
}

function check(name, args, env) {
  execFileSync(privateFile(name), args, {
    timeout: 30000, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"],
  });
}

function supervisor() {
  const children = new Set();
  const timers = new Set();
  let stopping = false;

  function later(callback, ms) {
    if (stopping) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, ms);
    timers.add(timer);
  }

  function start(name, args, env, failures = 0) {
    if (stopping) return;
    const since = Date.now();
    const child = spawn(privateFile(name), args, { env, stdio: ["ignore", "inherit", "inherit"] });
    children.add(child);
    child.on("error", err => console.error(`[${name}] ${err.message}`));
    child.once("close", (code, signal) => {
      children.delete(child);
      if (stopping) return;
      if (Date.now() - since > 60000) failures = 0;
      const seconds = Math.min(30, 2 ** failures);
      console.warn(`[${name}] 已退出（${signal || code}），${seconds} 秒后重启`);
      later(() => start(name, args, env, failures + 1), seconds * 1000);
    });
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    for (const timer of timers) clearTimeout(timer);
    for (const child of children) child.kill("SIGTERM");
    setTimeout(() => {
      for (const child of children) child.kill("SIGKILL");
    }, 7000).unref();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return { start, later, stop };
}

function startTuic(manager, tuic, file, env) {
  let attempts = 0;
  function waitForCertificate() {
    try {
      if (certificateReady(tuic)) {
        check("iway", ["--check", file], env);
        // iWay 自带证书监视器，后续续期由其热加载，不重启其他进程。
        manager.start("iway", [file], env);
        return;
      }
      if (attempts++ % 12 === 0) console.log(`[TUIC] 等待 Ferron 为 ${tuic.domain} 签发有效证书`);
    } catch (error) {
      // TOML 校验失败时，原始错误可能包含密码。
      console.error(`[TUIC] 证书或 iWay 配置校验失败（${error.code || error.status || "未知"}），将重试`);
    }
    manager.later(waitForCertificate, 5000);
  }
  waitForCertificate();
}

async function main() {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
    throw new Error("仅支持 Linux x64 和 arm64");
  }
  const input = { ...REQUIRED, ...OPTIONAL, ...process.env };
  process.umask(0o077);
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  fs.chmodSync(DATA, 0o700);
  const c = buildConfig(input, loadIdentity(privateFile("identity.json")));
  if (c.site === path.join(__dirname, "site") && !fs.existsSync(c.site)) {
    fs.mkdirSync(c.site);
    fs.writeFileSync(path.join(c.site, "index.html"), '<!doctype html><meta charset="utf-8"><title>网站首页</title><h1>网站首页</h1>\n');
  }
  checkSite(c.site);
  // 仅传递运行所需的环境变量，两个 Cloudflare 令牌分别交给对应的子进程。
  const env = { PATH: process.env.PATH, HOME: DATA, LANG: "C.UTF-8" };
  for (const release of selectedReleases(c)) await install(release);
  const ferronHttp = privateFile("ferron-http.kdl");
  const ferronHttps = privateFile("ferron.kdl");
  const shoes = privateFile("shoes.yaml");
  const iway = privateFile("iway.toml");
  if (c.argo) {
    writePrivate(ferronHttp, buildFerronHttp(c));
    // JSON 是 YAML 的子集，直接序列化避免路径和凭据破坏缩进。
    writePrivate(shoes, quote(buildShoes(c), null, 2) + "\n");
    check("shoes", ["check", shoes], env);
  }
  if (c.tuic) {
    fs.mkdirSync(privateFile("acme"), { recursive: true, mode: 0o700 });
    writePrivate(ferronHttps, buildFerronHttps(c));
    writePrivate(iway, buildIway(c));
  }
  const sub = path.join(__dirname, "sub.txt");
  writePrivate(sub, Buffer.from(buildLinks(c).join("\n")).toString("base64") + "\n");
  console.log(`[订阅] 已写入 ${sub}`);

  const manager = supervisor();
  try {
    if (c.argo) {
      console.log(`[XHTTP] 客户端通过 HTTP/3 连接 Cloudflare，请启用域名的 HTTP/3 并允许客户端访问 UDP ${c.argo.edgePort}`);
      console.log(`[Argo] 固定隧道服务选择 HTTP，回源 http://127.0.0.1:${c.httpPort}，路径留空，关闭 HTTP/2 Origin`);
      manager.start("shoes", [shoes], env);
      manager.start("ferron", ["-c", ferronHttp], env);
      manager.start("cloudflared", tunnelArgs(c.argo), { ...env, TUNNEL_TOKEN: input.ARGO_AUTH.trim() });
      checkXhttpOrigin(manager, c);
    }
    if (c.tuic) {
      manager.start("ferron", ["-c", ferronHttps], { ...env, CF_API_TOKEN: input.CF_API_TOKEN.trim() });
      startTuic(manager, c.tuic, iway, env);
    }
  } catch (error) {
    manager.stop();
    throw error;
  }
}

module.exports = {
  buildConfig, buildShoes, buildIway, buildFerronHttp, buildFerronHttps, buildLinks, tunnelArgs,
  selectedReleases, install, certificateReady, loadIdentity, probeXhttp,
};

if (require.main === module) {
  main().catch(error => {
    console.error(`[启动失败] ${error.message}`);
    process.exitCode = 1;
  });
}
