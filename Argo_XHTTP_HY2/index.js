"use strict";

const fs = require("node:fs");
const { checkRuntime } = require("./runtime");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const https = require("node:https");
const readline = require("node:readline");
const { inflateRawSync } = require("node:zlib");
const { spawn, execFileSync } = require("node:child_process");

// 共用一个 HTTPS 站点。HY2_PORT 和 ARGO_AUTH 至少填写一项。
const REQUIRED = {
  CF_API_TOKEN: "",
  CERT_DOMAIN: "",
  HY2_PORT: "",
  ARGO_AUTH: "",
};

// 可选。环境变量优先，留空项由程序自动处理。
const OPTIONAL = {
  // Hysteria2
  HY2_PASSWORD: "",       // 直连密码，留空按主机名派生，建议设置随机强密码
  HY2_MASQUERADE_URL: "", // 默认回源当前 Ferron HTTPS 站点，填 file 可改为直接读取 SITE_ROOT
  SERVER_IP: "",          // 直连地址，可填 IP 或域名，留空自动查询，失败时使用 CERT_DOMAIN
  HY2_UP_MBPS: "1000",    // 客户端 Brutal 上传速率，单位 Mbps，正整数
  HY2_DOWN_MBPS: "1000",  // 客户端 Brutal 下载速率，单位 Mbps，正整数

  // Ferron 与证书
  ACME_EMAIL: "",         // ACME 联系邮箱
  ACME_DIRECTORY_URL: "https://acme-v02.api.letsencrypt.org/directory", // 所有站点的 ACME 服务地址
  FERRON_HTTPS_PORT: "",  // HTTPS TCP 端口，兼容旧 CADDY_HTTPS_PORT，默认跟随 HY2_PORT 或 443
  FERRON_HTTP_PORT: "8080", // Argo 的本机 HTTP 回源，勿对公网开放此端口
  SITE_ROOT: "site",      // Ferron 和 HY2 共用的公开静态目录，相对路径以项目目录为准

  // Argo 与 XHTTP
  ARGO_DOMAIN: "",        // 可选，生成 XHTTP 订阅时填写公网隧道域名，Ferron 不为它申请证书
  ARGO_PROTOCOL: "quic",  // 隧道传输协议，当前仅支持 quic
  ARGO_CONNECTIONS: "1",  // 隧道连接数，取值 1 到 4
  UUID: "",               // VLESS UUID v4，留空按主机名派生，建议设置随机值
  XHTTP_PORT: "8001",     // Xray 本机 TCP 端口，须与 Ferron HTTPS 端口不同
  XHTTP_PATH: "",         // XHTTP 请求路径，默认 /<UUID>-xhttp
  CFIP: "www.teamviewer.com", // XHTTP 订阅连接地址，可填 IP 或域名
  CFPORT: "443",          // XHTTP 订阅连接端口
};

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, ".tmp");
const MAX_BYTES = 100 * 1024 * 1024;
const CLOUDFLARED_BIN = path.join(DATA_DIR, "cf");
const FERRON_BIN = path.join(DATA_DIR, "fr");
const FERRON_CONFIG = path.join(DATA_DIR, "ferron.kdl");
const XRAY_BIN = path.join(DATA_DIR, "xy");
const XRAY_CONFIG = path.join(DATA_DIR, "xray.json");
const SING_BIN = path.join(DATA_DIR, "sb");
const SING_CONFIG = path.join(DATA_DIR, "sing-box.json");
const CLIENT_CONFIG = path.join(DATA_DIR, "hy2-client.json");
const URL_PATH = path.join(ROOT, "sub.txt");
const SERVICE_DIR = path.join(ROOT, "s6_services");
const EDGE_NAMES = {
  HKG: "香港", TPE: "台湾", NRT: "东京", HND: "东京", KIX: "大阪", ICN: "韩国",
  SIN: "新加坡", BKK: "泰国", MNL: "菲律宾", SGN: "越南", LAX: "洛杉矶",
  DFW: "达拉斯", SJC: "圣何塞", SEA: "西雅图", JFK: "纽约", ORD: "芝加哥",
  LHR: "伦敦", FRA: "法兰克福", CDG: "巴黎", AMS: "阿姆斯特丹", HEL: "赫尔辛基",
};

const log = (message) => process.stdout.write(`${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;
const children = new Set();
const retryTimers = new Set();

function settingsFrom(env) {
  const values = { ...REQUIRED, ...OPTIONAL };
  for (const key of Object.keys(values)) {
    values[key] = String(env[key] ?? "").trim() || String(values[key]).trim();
  }
  if (!env.XHTTP_PORT && env.ARGO_PORT) values.XHTTP_PORT = env.ARGO_PORT;
  if (!env.SITE_ROOT && env.ARGO_SITE_ROOT) values.SITE_ROOT = env.ARGO_SITE_ROOT;
  if (!values.FERRON_HTTPS_PORT && env.CADDY_HTTPS_PORT) values.FERRON_HTTPS_PORT = env.CADDY_HTTPS_PORT;
  return values;
}

function publish(file, data, mode) {
  const tmp = file + "." + crypto.randomBytes(8).toString("hex") + ".part";
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function value(env, name, fallback = "") {
  return String(env[name] ?? fallback).trim();
}

function parsePort(raw, name, { optional = false } = {}) {
  const input = String(raw ?? "").trim();
  if (optional && (input === "" || input === "0")) return null;
  if (!/^\d+$/.test(input)) throw new Error(`${name} must be an integer port`);
  const port = Number(input);
  if (port < 1 || port > 65535) throw new Error(`${name} must be between 1 and 65535`);
  return port;
}

function validateDnsName(host, name) {
  if (require("node:net").isIP(host) || !host || host.length > 253 || host.startsWith("*.") || host.endsWith(".")) {
    throw new Error(`${name} must be a concrete DNS hostname`);
  }
  const labels = host.toLowerCase().split(".");
  if (labels.length < 2 || labels.some((label) =>
    label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error(`${name} must be a valid DNS hostname`);
  }
  return host.toLowerCase();
}

function validUuid(uuid) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid);
}

function buildMasquerade(env, certDomain, httpsPort, siteRoot) {
  const target = value(env, "HY2_MASQUERADE_URL").toLowerCase();
  if (target === "file") return { type: "file", directory: siteRoot };
  const base = `https://${certDomain}`;
  const origin = `${base}:${httpsPort}`;
  // 请求可能包含 Cookie 和认证头，回源只允许本站，保留原始请求路径。
  const configured = target.replace(/\/$/, "");
  if (target && configured !== origin && !(httpsPort === 443 && configured === base)) {
    throw new Error(`HY2_MASQUERADE_URL must be ${origin}, file, or empty`);
  }
  return { type: "proxy", url: httpsPort === 443 ? base : origin, rewrite_host: true };
}

function buildConfig(env, { filePath, uuid, hy2Password } = {}) {
  const fileRoot = path.resolve(filePath || value(env, "FILE_PATH", ".tmp"));
  const cfToken = value(env, "CF_API_TOKEN");
  const directoryUrl = value(env, "ACME_DIRECTORY_URL", OPTIONAL.ACME_DIRECTORY_URL);
  const hy2Port = parsePort(value(env, "HY2_PORT"), "HY2_PORT", { optional: true });
  const argoPort = parsePort(value(env, "XHTTP_PORT", value(env, "ARGO_PORT", OPTIONAL.XHTTP_PORT)), "XHTTP_PORT");
  const argoDomain = value(env, "ARGO_DOMAIN").toLowerCase();
  const argoToken = value(env, "ARGO_AUTH");
  if (argoDomain && !argoToken) throw new Error("ARGO_DOMAIN requires ARGO_AUTH");
  const enableHy2 = hy2Port !== null;
  const enableArgo = Boolean(argoToken);
  if (!enableHy2 && !enableArgo) throw new Error("请在 index.js 顶部设置 HY2_PORT 或 ARGO_AUTH");
  const enableHttps = enableHy2 || Boolean(value(env, "CERT_DOMAIN"));
  const httpsPort = enableHttps ? parsePort(value(env, "FERRON_HTTPS_PORT") || value(env, "CADDY_HTTPS_PORT") || hy2Port || "443", "FERRON_HTTPS_PORT") : null;
  const httpPort = enableArgo ? parsePort(value(env, "FERRON_HTTP_PORT") || OPTIONAL.FERRON_HTTP_PORT, "FERRON_HTTP_PORT") : null;
  if (enableArgo && (httpPort === argoPort || httpsPort === argoPort || httpPort === httpsPort)) {
    throw new Error("FERRON_HTTP_PORT, FERRON_HTTPS_PORT and XHTTP_PORT must use different TCP ports");
  }
  if (enableHttps && !cfToken) throw new Error("DNS-01 requires CF_API_TOKEN with Zone:Read and DNS:Edit permissions");
  if (argoDomain) validateDnsName(argoDomain, "ARGO_DOMAIN");
  const certDomain = enableHttps ? validateDnsName(value(env, "CERT_DOMAIN"), "CERT_DOMAIN") : "";
  if (enableHttps && certDomain === argoDomain) throw new Error("CERT_DOMAIN and ARGO_DOMAIN must be different for direct DNS and Tunnel routing");

  let clientUuid = uuid || value(env, "UUID") || crypto.randomUUID();
  if (!validUuid(clientUuid)) throw new Error("UUID must be a valid UUID v4");
  clientUuid = clientUuid.toLowerCase();
  const password = hy2Password || value(env, "HY2_PASSWORD") || crypto.randomBytes(24).toString("base64url");
  if (enableHy2 && /[\r\n]/.test(password)) throw new Error("HY2_PASSWORD must not contain newlines");

  const xhttpPath = value(env, "XHTTP_PATH") || `/${clientUuid}-xhttp`;
  const certDir = path.join(fileRoot, "ferron-tls");
  let directory;
  try { directory = new URL(directoryUrl); } catch { throw new Error("ACME_DIRECTORY_URL must be an absolute URL"); }
  if (directory.protocol !== "https:" || /[{}]/.test(directoryUrl)) throw new Error("ACME_DIRECTORY_URL must use HTTPS");
  const acmeEmail = value(env, "ACME_EMAIL");
  if (acmeEmail && !/^[^\s@{}"]+@[^\s@{}"]+$/.test(acmeEmail)) throw new Error("Invalid ACME_EMAIL");
  const xrayConfig = { inbounds: [], outbounds: [{ protocol: "freedom" }] };
  if (enableArgo) {
    if (!xhttpPath.replace(/\/+$/, "").startsWith("/") || /[\s?#*{}"`\\]/.test(xhttpPath)) throw new Error("XHTTP_PATH must start with / and contain no whitespace, query, fragment, wildcard, or KDL delimiters");
    const argoProtocol = value(env, "ARGO_PROTOCOL", "quic").toLowerCase();
    if (argoProtocol !== "quic") throw new Error("ARGO_PROTOCOL must be quic");
    const argoConnections = Number(value(env, "ARGO_CONNECTIONS", "1"));
    if (!Number.isInteger(argoConnections) || argoConnections < 1 || argoConnections > 4) throw new Error("ARGO_CONNECTIONS must be an integer from 1 to 4");
    xrayConfig.inbounds.push({
      listen: "127.0.0.1", port: argoPort, protocol: "vless",
      settings: { clients: [{ id: clientUuid }], decryption: "none" },
      streamSettings: {
        network: "xhttp", security: "none",
        xhttpSettings: { path: xhttpPath, mode: "auto" },
        sockopt: { trustedXForwardedFor: ["X-Forwarded-For", "CF-Connecting-IP"] },
      },
    });
  }
  const siteRoot = path.resolve(ROOT, value(env, "SITE_ROOT") || value(env, "ARGO_SITE_ROOT") || "site");
  if (/[{}\x00-\x1f]/.test(siteRoot + fileRoot)) throw new Error("SITE_ROOT and data paths cannot contain placeholders or control characters");
  const singBoxConfig = enableHy2 ? {
    inbounds: [{
      type: "hysteria2", tag: "hy2-in", listen: "::", listen_port: hy2Port,
      users: [{ password }],
      ignore_client_bandwidth: false,
      masquerade: buildMasquerade(env, certDomain, httpsPort, siteRoot),
      tls: {
        enabled: true, alpn: ["h3"],
        certificate_path: path.join(certDir, certDomain + ".crt"),
        key_path: path.join(certDir, certDomain + ".key"),
      },
    }],
  } : null;
  function bandwidth(name) {
    const raw = value(env, name) || OPTIONAL[name];
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) {
      throw new Error(name + " must be a positive integer in Mbps (max 2147483647)");
    }
    return Number(raw);
  }
  return {
    xrayConfig, singBoxConfig, uuid: clientUuid, hy2Password: password, enableHy2, enableArgo,
    hy2Bandwidth: enableHy2 ? { up_mbps: bandwidth("HY2_UP_MBPS"), down_mbps: bandwidth("HY2_DOWN_MBPS") } : null,
    acmeEmail, directoryUrl: directory.href,
    hy2Port, argoPort, argoDomain, httpPort, httpsPort, certDomain, certDir, xhttpPath,
    siteRoot,
    argoToken, argoProtocol: value(env, "ARGO_PROTOCOL", "quic").toLowerCase(),
    argoConnections: Number(value(env, "ARGO_CONNECTIONS", "1")),
  };
}

function buildHy2Client(settings, address) {
  const server = uriHost(address).replace(/^\[(.*)\]$/, "$1");
  return {
    outbounds: [{
      type: "hysteria2", tag: "hy2-out", server, server_port: settings.hy2Port,
      password: settings.hy2Password, ...settings.hy2Bandwidth,
      disable_chrome_parrot: false,
      tls: { enabled: true, server_name: settings.certDomain, alpn: ["h3"] },
    }],
  };
}

// Ferron 2 的 listen_ip 作用于整个进程。双入口用站点地址和来源限制本机 HTTP。
function buildFerronConfig(settings) {
  const { siteRoot, httpPort, httpsPort, certDomain, certDir, directoryUrl, acmeEmail, xhttpPath, argoPort } = settings;
  const q = JSON.stringify;
  const lines = [
    'globals {',
    '  protocols "h1" "h2"',
    '  error_log_stderr #true',
    ...(!httpsPort ? ['  listen_ip "127.0.0.1"'] : []),
    `  default_http_port ${httpPort ?? "#null"}`,
    `  default_https_port ${httpsPort ?? "#null"}`,
    ...(httpPort ? ['  buffer_request #null', '  buffer_response #null'] : []),
    '}',
    'snippet "site" {',
    `  root ${q(siteRoot)}`,
    '}',
  ];
  if (httpsPort) {
    lines.push(
      `"${certDomain}:${httpsPort}" {`,
      '  use "site"',
      '  auto_tls #true',
      `  auto_tls_cache ${q(path.join(certDir, "acme"))}`,
      `  auto_tls_directory ${q(directoryUrl)}`,
      '  auto_tls_challenge "dns-01" provider="cloudflare" api_key="{env:CF_API_TOKEN}"',
      ...(acmeEmail ? [`  auto_tls_contact ${q(acmeEmail)}`] : []),
      `  auto_tls_save_data ${q(path.join(certDir, certDomain + ".crt"))} ${q(path.join(certDir, certDomain + ".key"))}`,
      '}',
    );
  }
  if (httpPort) {
    lines.push(
      `"127.0.0.1:${httpPort}" {`,
      '  allow "127.0.0.1"',
      '  use "site"',
      '  auto_tls #false',
      `  location ${q(xhttpPath)} remove_base=#false {`,
      `    proxy "http://127.0.0.1:${argoPort}"`,
      '    proxy_http2_only #true',
      '    proxy_keepalive #true',
      '  }',
      '}',
    );
  }
  return lines.join("\n") + "\n";
}

function fetchLatestRelease(repo) {
  return new Promise((resolve, reject) => {
    const request = https.get(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { "User-Agent": "Argo_XHTTP_HY2", Accept: "application/vnd.github+json" },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`读取 ${repo} GitHub Release 失败：HTTP ${response.statusCode}`));
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("error", reject);
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) { reject(error); }
      });
    }).on("error", reject);
    request.setTimeout(20000, () => request.destroy(new Error(`查询 ${repo} 最新版超时`)));
  });
}

function migrateBinary(bin, oldName) {
  const old = path.join(path.dirname(bin), oldName);
  if (!fs.existsSync(bin) && fs.lstatSync(old, { throwIfNoEntry: false })?.isFile()) {
    fs.renameSync(old, bin);
  }
}

// 只写入已提取且通过 ELF 检查的短名程序。验证成功后原子替换，失败保留旧版。
function installBinary(bin, bytes, validate) {
  const name = path.basename(bin);
  checkRuntime(bytes, process.arch, name);
  const temp = fs.mkdtempSync(bin + "-");
  const candidate = path.join(temp, name);
  try {
    fs.writeFileSync(candidate, bytes, { mode: 0o700, flag: "wx" });
    validate(candidate);
    fs.renameSync(candidate, bin);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function cloudflaredRelease(release, arch = process.arch) {
  const name = "cloudflared-linux-" + (arch === "arm64" ? "arm64" : "amd64");
  return releaseAsset(release, name, "cloudflare/cloudflared");
}

// 固定已验证的 Ferron 2 KDL 版本。Ferron 3 改用了不同的配置格式。
function ferronRelease(arch = process.arch) {
  const target = { x64: "x86_64", arm64: "aarch64" }[arch];
  if (!target) throw new Error("Unsupported Ferron architecture");
  const sha256 = {
    x64: "22e766aaa445708b4a8c0853938c769dc984e97b67575fecacc24a716033ecc2",
    arm64: "7c8098452f0dda19615e1b3a9de84e2c25e2ec5508663463937329a25ff751da",
  }[arch];
  const url = `https://github.com/ferronweb/ferron/releases/download/2.8.1/ferron-2.8.1-${target}-unknown-linux-musl.zip`;
  return { url, sha256 };
}

async function ensureFerron(env, offline) {
  function validate(bin) {
    const version = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10000, env });
    if (!/^Ferron 2\.8\.1\s/.test(version)) throw new Error("需要 Ferron 2.8.1");
  }
  if (fs.existsSync(FERRON_BIN)) {
    try {
      checkRuntime(FERRON_BIN);
      fs.chmodSync(FERRON_BIN, 0o700);
      validate(FERRON_BIN);
      return;
    } catch (error) { log(`[Ferron] ${error.message}，重新下载`); }
  }
  if (offline) throw new Error("--offline 需要可用的 " + FERRON_BIN);
  const { url, sha256 } = ferronRelease();
  const archive = await downloadAsset(url, "Ferron", sha256);
  installBinary(FERRON_BIN, extractZip(archive, "ferron"), validate);
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(dir + " 需要真实目录");
  fs.chmodSync(dir, 0o700);
}

function writePrivate(file, contents) {
  publish(file, contents, 0o600);
}

function genPassword(seed) {
  return crypto.createHash("sha256").update(`${seed}-hysteria2`).digest("hex").slice(0, 32);
}

function genUuid(seed) {
  const hash = crypto.createHash("md5").update(`${seed}-uuid`).digest("hex");
  const variant = ((Number.parseInt(hash.slice(16, 18), 16) & 0x3f) | 0x80).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(18, 20)}-${hash.slice(20, 32)}`;
}

function getIdentity(seed = os.hostname() || "fixed-seed") {
  return { uuid: genUuid(seed), password: genPassword(seed) };
}

function fetchPublicIp(fallback) {
  const requestIp = (url) => new Promise((resolve, reject) => {
    https.get(url, { timeout: 4000, headers: { "User-Agent": "Argo_XHTTP_HY2" } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => response.statusCode === 200 && body.trim() ? resolve(body.trim()) : reject(new Error("public IP lookup failed")));
    }).on("timeout", function onTimeout() { this.destroy(new Error("public IP lookup timed out")); }).on("error", reject);
  });
  return requestIp("https://api.ipify.org")
    .catch(() => requestIp("https://ipv4.icanhazip.com"))
    .catch(() => fallback);
}

async function downloadAsset(url, name, sha256) {
  try {
    return await download(url, name, sha256);
  } catch (error) {
    if (!["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "ERR_STREAM_PREMATURE_CLOSE"].includes(error.code) &&
        !/下载超时|HTTP 5\d\d/.test(error.message)) throw error;
    log(`[下载] ${name} 连接中断，2 秒后重试`);
    await sleep(2000);
    return download(url, name, sha256);
  }
}

async function download(url, name, sha256, remaining = 8) {
  const response = await new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "Argo_XHTTP_HY2" } }, resolve);
    request.on("error", reject);
    request.setTimeout(30000, () => request.destroy(new Error("下载超时")));
  });
  if (response.statusCode !== 200) {
    response.resume();
    if (remaining && [301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      const next = new URL(response.headers.location, url);
      if (next.protocol === "https:") return download(next, name, sha256, remaining - 1);
    }
    throw new Error(`${name} 下载失败：HTTP ${response.statusCode}`);
  }
  return readDownload(response, name, sha256);
}

async function readDownload(response, name, sha256) {
  const length = Number(response.headers["content-length"]);
  if (length > MAX_BYTES) {
    response.destroy();
    throw new Error(`${name} 下载超过 100 MiB`);
  }
  const buffer = Number.isSafeInteger(length) && length >= 0 ? Buffer.allocUnsafe(length) : null;
  const chunks = [];
  const hash = sha256 && crypto.createHash("sha256");
  let bytes = 0;
  let lastReport = Date.now();
  for await (const chunk of response) {
    if (bytes + chunk.length > MAX_BYTES) throw new Error(`${name} 下载超过 100 MiB`);
    if (buffer) {
      if (bytes + chunk.length > length) throw new Error(`${name} 下载长度不符`);
      chunk.copy(buffer, bytes);
    } else chunks.push(chunk);
    if (hash) hash.update(chunk);
    bytes += chunk.length;
    if (Date.now() - lastReport >= 15000) {
      const progress = buffer ? Math.floor(bytes * 100 / length) + "%" : (bytes / 1048576).toFixed(1) + " MiB";
      log(`[下载] ${name} ${progress}`);
      lastReport = Date.now();
    }
  }
  if (!bytes || (buffer && bytes !== length)) throw new Error(`${name} 下载不完整`);
  if (hash && hash.digest("hex") !== sha256) throw new Error(`${name} SHA-256 校验失败`);
  return buffer || Buffer.concat(chunks, bytes);
}

// Xray 的普通 ZIP 包还包含地理数据。只按中央目录读取指定文件，不展开其他条目。
function extractZip(archive, member) {
  const invalid = () => new Error(`${member} ZIP 目录或文件长度无效`);
  let end = archive.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && (archive.readUInt32LE(end) !== 0x06054b50 ||
      end + 22 + archive.readUInt16LE(end + 20) !== archive.length)) end--;
  if (end < min || archive.readUInt32LE(end + 4) !== 0) throw invalid();
  const entries = archive.readUInt16LE(end + 10);
  const directory = archive.readUInt32LE(end + 16);
  if (directory + archive.readUInt32LE(end + 12) !== end) throw invalid();
  let pos = directory;
  for (let i = 0; i < entries; i++) {
    if (pos + 46 > end || archive.readUInt32LE(pos) !== 0x02014b50) throw invalid();
    const nameEnd = pos + 46 + archive.readUInt16LE(pos + 28);
    const next = nameEnd + archive.readUInt16LE(pos + 30) + archive.readUInt16LE(pos + 32);
    if (next > end) throw invalid();
    if (archive.toString("utf8", pos + 46, nameEnd) === member) {
      const method = archive.readUInt16LE(pos + 10);
      const packed = archive.readUInt32LE(pos + 20);
      const size = archive.readUInt32LE(pos + 24);
      const local = archive.readUInt32LE(pos + 42);
      if (!size || size > MAX_BYTES || local + 30 > directory ||
          archive.readUInt32LE(local) !== 0x04034b50 || archive.readUInt16LE(local + 8) !== method ||
          (archive.readUInt16LE(pos + 8) & 1)) throw invalid();
      const fileEnd = local + 30 + archive.readUInt16LE(local + 26);
      const start = fileEnd + archive.readUInt16LE(local + 28);
      if (start + packed > directory || archive.toString("utf8", local + 30, fileEnd) !== member) throw invalid();
      const data = archive.subarray(start, start + packed);
      if (method === 0) {
        if (packed !== size) throw invalid();
        return data;
      }
      if (method !== 8) throw new Error(`${member} ZIP 压缩方式不支持`);
      const bytes = inflateRawSync(data, { maxOutputLength: size });
      if (bytes.length !== size) throw invalid();
      return bytes;
    }
    pos = next;
  }
  throw new Error(`ZIP 中找不到 ${member}`);
}

function extractTarGz(archive, member) {
  // tar 从标准输入读取压缩包，-O 只向标准输出写入目标程序。
  return execFileSync("tar", ["-xzOf", "-", member], {
    input: archive, maxBuffer: MAX_BYTES, timeout: 60000, env: { PATH: process.env.PATH },
  });
}

function xrayRelease(release, arch = process.arch) {
  const name = arch === "arm64" ? "Xray-linux-arm64-v8a.zip" : "Xray-linux-64.zip";
  return { ...releaseAsset(release, name, "XTLS/Xray-core"), member: "xray" };
}

function singBoxRelease(release, arch = process.arch) {
  const version = release.tag_name?.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("sing-box 版本无效");
  const folder = `sing-box-${version}-linux-${arch === "arm64" ? "arm64" : "amd64"}-musl`;
  return { ...releaseAsset(release, folder + ".tar.gz", "SagerNet/sing-box"), member: folder + "/sing-box" };
}

function releaseAsset(release, name, repo) {
  const asset = release.assets.find(item => item.name === name);
  if (!asset || release.draft || release.prerelease || !release.tag_name) throw new Error(`${repo} 正式版中找不到 ${name}`);
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest);
  if (!digest) throw new Error(`${name} 缺少有效的 SHA-256 摘要`);
  if (!/^v?\d+\.\d+\.\d+$/.test(release.tag_name)) throw new Error("版本无效");
  const url = new URL(asset.browser_download_url);
  if (url.href !== `https://github.com/${repo}/releases/download/${release.tag_name}/${name}`) {
    throw new Error(`${repo} 下载地址无效`);
  }
  return { url: url.href, version: release.tag_name.replace(/^v/, ""), sha256: digest[1].toLowerCase() };
}

const XRAY = {
  bin: XRAY_BIN, repo: "XTLS/Xray-core", release: xrayRelease, version: /^Xray\s+(\S+)/m,
  config: XRAY_CONFIG, check: ["run", "-test", "-c"], extract: extractZip,
};
const SING = {
  bin: SING_BIN, repo: "SagerNet/sing-box", release: singBoxRelease, version: /^sing-box version\s+(\S+)/m,
  config: SING_CONFIG, check: ["check", "-c"], extract: extractTarGz,
};

const TUNNEL = {
  bin: CLOUDFLARED_BIN, repo: "cloudflare/cloudflared", release: cloudflaredRelease,
  version: /^cloudflared version\s+(\S+)/m, extract: data => data,
};

async function ensureCore(core, env, offline) {
  const name = path.basename(core.bin);
  function versionOf(bin) {
    const output = execFileSync(bin, [core === TUNNEL ? "--version" : "version"], { encoding: "utf8", timeout: 10000, env });
    const version = core.version.exec(output)?.[1];
    if (!version) throw new Error(`无法识别 ${name} 版本`);
    return version;
  }
  let installed;
  if (fs.existsSync(core.bin)) {
    fs.chmodSync(core.bin, 0o700);
    try { checkRuntime(core.bin); installed = versionOf(core.bin); }
    catch { log(`[${name}] 本地程序不可用，尝试重新下载`); }
  }
  if (offline && !installed) throw new Error("--offline 需要可用的 " + core.bin);
  if (offline || (core === TUNNEL && installed)) return;
  try {
    const { url, sha256, version, member } = core.release(await fetchLatestRelease(core.repo));
    if (installed === version) return;
    log(`[下载] ${name} ${version}`);
    const archive = await downloadAsset(url, name, sha256);
    installBinary(core.bin, core.extract(archive, member), candidate => {
      if (versionOf(candidate) !== version) throw new Error(`${name} 版本与发布记录不符`);
    });
  } catch (error) {
    if (!installed) throw error;
    log(`[${name}] 更新失败，继续使用本地 ${installed}：${error.message}`);
  }
}

function checkCore(core, config, env) {
  const temp = core.config + ".part.json";
  try {
    writePrivate(temp, `${JSON.stringify(config, null, 2)}\n`);
    execFileSync(core.bin, [...core.check, temp], { stdio: "inherit", timeout: 30000, env });
    fs.renameSync(temp, core.config);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function findCertificate(dir, domain, now = Date.now()) {
  try {
    const chain = fs.readFileSync(path.join(dir, domain + ".crt"));
    const cert = new crypto.X509Certificate(chain);
    const expires = Date.parse(cert.validTo);
    if (Date.parse(cert.validFrom) > now || expires <= now || !cert.checkHost(domain)) return null;
    const key = fs.readFileSync(path.join(dir, domain + ".key"));
    if (!cert.checkPrivateKey(crypto.createPrivateKey(key))) return null;
    return { chain, key, expires };
  } catch (error) {
    // Ferron 可能尚未写完同一轮签发的证书和私钥。
    if (error.code === "EACCES" || error.code === "EPERM") throw error;
    return null;
  }
}

function scheduleRetry(callback, delay, label) {
  if (stopping) return;
  const timer = setTimeout(() => {
    retryTimers.delete(timer);
    Promise.resolve().then(callback).catch((error) => log(`[${label}] ${error.message}`));
  }, delay);
  retryTimers.add(timer);
}

function attachLogs(child, label, { lines = false } = {}) {
  if (lines) {
    const reader = readline.createInterface({ input: child.stderr });
    reader.on("line", (line) => {
      const clean = line.replace(/\u001b\[[0-9;]*m/g, "");
      const region = clean.match(/(?:location|region)["=:\s]+([a-zA-Z0-9]{3,4})/i)
        || clean.match(/Registered tunnel connection.*?\b([A-Z0-9]{3,4})\b/i);
      if (region) {
        const code = region[1].toUpperCase();
        const name = EDGE_NAMES[code.replace(/[0-9]/g, "")] || code;
        log(`[Argo] 已连接 Cloudflare 边缘节点 ${code}（${name}）`);
      }
    });
  } else {
    child.stdout?.on("data", (chunk) => process.stdout.write(`[${label}] ${chunk}`));
    child.stderr?.on("data", (chunk) => process.stderr.write(`[${label}] ${chunk}`));
  }
  child.on("error", (error) => log(`[${label}] 进程启动失败：${error.message}`));
}

function startService(service) {
  if (stopping) return;
  const { name, env, run, tls } = service;
  if (tls && !findCertificate(path.dirname(tls.certificate_path), service.domain)) {
    if (!service.waiting) log("[sing-box] 等待 Ferron 生成有效证书");
    service.waiting = true;
    scheduleRetry(() => startService(service), 3000, name);
    return;
  }
  const pidFile = path.join(DATA_DIR, name + ".pid");
  const lines = name === "cloudflared";
  const child = spawn(run, [], {
    stdio: lines ? ["ignore", "ignore", "pipe"] : ["ignore", "inherit", "inherit"], env,
  });
  children.add(child);
  if (child.pid) writePrivate(pidFile, String(child.pid));
  attachLogs(child, name, { lines });
  child.once("close", (code, signal) => {
    children.delete(child);
    fs.rmSync(pidFile, { force: true });
    if (stopping) return;
    log(`[警告] ${name} 已退出（code=${code}, signal=${signal}），3 秒后重启`);
    scheduleRetry(() => startService(service), 3000, name);
  });
}

function buildLinks(settings, publicIp, cfIp, cfPort) {
  const links = [];
  if (settings.enableHy2) {
    const query = new URLSearchParams({ sni: settings.certDomain, insecure: "0" });
    links.push(`hysteria2://${encodeURIComponent(settings.hy2Password)}@${uriHost(publicIp)}:${settings.hy2Port}?${query}#Hysteria2`);
  }
  if (settings.argoDomain) {
    const query = new URLSearchParams({
      encryption: "none", security: "tls", alpn: "h3", sni: settings.argoDomain,
      fp: "chrome", type: "xhttp", mode: "auto", host: settings.argoDomain, path: settings.xhttpPath,
    });
    links.push(`vless://${settings.uuid}@${uriHost(cfIp)}:${cfPort}?${query}#Argo-XHTTP-Xray`);
  }
  return links;
}

function uriHost(host) {
  const value = String(host).trim();
  if (!value || /[\s/@?#]/.test(value)) throw new Error("CFIP/SERVER_IP must be an IP address or DNS hostname");
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}

function writeSubscription(links) {
  if (!links.length) {
    fs.rmSync(URL_PATH, { force: true });
    return;
  }
  const text = `${Buffer.from(links.join("\n")).toString("base64")}\n`;
  writePrivate(URL_PATH, text);
  log(`[链接] Base64 订阅已写入 ${URL_PATH}`);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`[退出] 收到 ${signal}，停止子进程`);
  for (const timer of retryTimers) clearTimeout(timer);
  retryTimers.clear();
  const closed = [...children].map((child) => new Promise((resolve) => child.once("close", resolve)));
  for (const child of children) {
    try { child.kill("SIGCONT"); child.kill("SIGTERM"); } catch {}
  }
  await Promise.race([Promise.all(closed), sleep(5000)]);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }
  process.exit(0);
}

// Node 和 s6 都执行同一份 run，脚本最后用 exec 交出进程和信号处理。
function services(settings) {
  const list = [{
    name: "ferron", bin: FERRON_BIN, args: ["-c", FERRON_CONFIG],
    token: settings.httpsPort ? "CF_API_TOKEN" : null,
  }];
  if (settings.enableArgo) list.push(
    { name: "xray", bin: XRAY_BIN, args: ["run", "-c", XRAY_CONFIG] },
    { name: "cloudflared", bin: CLOUDFLARED_BIN, token: "TUNNEL_TOKEN", args: [
      "tunnel", "--no-autoupdate", "--retries", "5", "--grace-period", "1s",
      "--protocol", settings.argoProtocol, "--ha-connections", String(settings.argoConnections), "run",
    ] },
  );
  if (settings.enableHy2) list.push({
    name: "sing-box", bin: SING_BIN, args: ["run", "-c", SING_CONFIG],
    domain: settings.certDomain, tls: settings.singBoxConfig.inbounds[0].tls,
  });
  return list;
}

// 旧版的两个 Ferron 目录只用于清理已生成的脚本和令牌。
const names = ["ferron-https", "ferron-http", "ferron", "xray", "cloudflared", "sing-box"];
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";

function runScript(service) {
  const { name, bin, args, token, tls } = service;
  const lines = [
    "#!/bin/sh", "set -eu", "umask 077", "cd " + quote(ROOT),
    "unset CF_API_TOKEN ARGO_AUTH TUNNEL_TOKEN HY2_PASSWORD UUID XHTTP_PATH CADDY_CF_API_TOKEN",
  ];
  if (token) lines.push(token + '=$(cat .tmp/' + name + '.token)', 'test -n "$' + token + '"', "export " + token);
  if (tls) lines.push(
    "while [ ! -s " + quote(tls.certificate_path) + " ] || [ ! -s " + quote(tls.key_path) + " ]; do sleep 2; done",
    quote(bin) + " check -c " + quote(SING_CONFIG),
  );
  lines.push("exec " + [bin, ...args].map(quote).join(" "), "");
  return lines.join("\n");
}

function controlScript({ name, bin }, pause) {
  const flag = pause ? "-p" : "-c";
  return [
    "#!/bin/sh", "set -eu",
    // s6-overlay 将 services.d 中的定义复制到运行目录。也支持直接用 s6-svscan。
    'dir=$(dirname "$0")',
    'for svc in "/run/service/' + name + '" "$dir"; do',
    '  if [ -p "$svc/supervise/control" ] && s6-svok "$svc" 2>/dev/null; then exec s6-svc ' + flag + ' "$svc"; fi',
    "done",
    // 前台 Node 启动时仅操作仍属于本项目、运行对应二进制的进程。
    "cd " + quote(ROOT),
    "pid=$(cat .tmp/" + name + ".pid)",
    'case "$pid" in ""|*[!0-9]*) exit 1;; esac',
    'test "/proc/$pid/exe" -ef ' + quote(bin),
    'test "$(awk \'/^PPid:/ {print $2}\' /proc/$pid/status)" = "$(cat .tmp/index.pid)"',
    'kill -' + (pause ? "STOP" : "CONT") + ' "$pid"', "",
  ].join("\n");
}

function generateScripts(list, tokens, directory = SERVICE_DIR, data = DATA_DIR) {
  ensurePrivateDir(directory);
  for (const name of names) {
    const dir = path.join(directory, name);
    const secret = path.join(data, name + ".token");
    const service = list.find(item => item.name === name);
    if (!service?.token) fs.rmSync(secret, { force: true });
    if (!service) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const file of ["run", "pause", "resume"]) fs.rmSync(path.join(dir, file), { force: true });
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
      continue;
    }
    ensurePrivateDir(dir);
    if (service.token) writePrivate(secret, tokens[service.token]);
    publish(path.join(dir, "run"), runScript(service), 0o700);
    publish(path.join(dir, "pause"), controlScript(service, true), 0o700);
    publish(path.join(dir, "resume"), controlScript(service, false), 0o700);
  }
}

function lockDirectory() {
  const lock = path.join(DATA_DIR, "index.pid");
  const temp = lock + "." + process.pid;
  writePrivate(temp, String(process.pid));
  try {
    if (fs.existsSync(lock)) {
      const pid = fs.readFileSync(lock, "utf8");
      if (!/^\d+$/.test(pid) || (Number(pid) !== process.pid && fs.existsSync("/proc/" + pid))) throw new Error("本目录已有 index.js 在运行");
      fs.unlinkSync(lock);
    }
    fs.linkSync(temp, lock);
    process.once("exit", () => fs.rmSync(lock, { force: true }));
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function main(args = process.argv.slice(2)) {
  if (args.some(arg => !["--offline", "--generate-only"].includes(arg))) {
    throw new Error("用法 node index.js [--offline] [--generate-only]");
  }
  const offline = args.includes("--offline");
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("仅支持 Linux amd64/arm64");
  process.umask(0o077);
  const input = settingsFrom(process.env);
  const identity = getIdentity();
  const settings = buildConfig(input, {
    filePath: DATA_DIR,
    uuid: input.UUID || identity.uuid,
    hy2Password: input.HY2_PASSWORD || identity.password,
  });
  if (!fs.statSync(settings.siteRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error("网站目录不存在 " + settings.siteRoot);
  const env = { ...process.env };
  for (const key of [...Object.keys(input), "CADDY_CF_API_TOKEN", "TUNNEL_TOKEN"]) delete env[key];
  if (settings.enableHy2 && !input.HY2_PASSWORD) log("[安全提示] HY2_PASSWORD 按主机名派生，建议填写随机密码");
  if (settings.enableArgo && !input.UUID) log("[安全提示] UUID 按主机名派生，建议填写随机 UUID v4");
  ensurePrivateDir(DATA_DIR);
  lockDirectory();
  if (settings.httpsPort) ensurePrivateDir(settings.certDir);
  if (settings.enableArgo) {
    migrateBinary(XRAY_BIN, "xray");
    migrateBinary(CLOUDFLARED_BIN, "cloudflared");
    await ensureCore(XRAY, env, offline);
    await ensureCore(TUNNEL, env, offline);
  }
  if (settings.enableHy2) {
    migrateBinary(SING_BIN, "sing-box");
    await ensureCore(SING, env, offline);
  }
  migrateBinary(FERRON_BIN, "ferron");
  await ensureFerron(env, offline);
  writePrivate(FERRON_CONFIG, buildFerronConfig(settings));
  if (settings.enableArgo) checkCore(XRAY, settings.xrayConfig, env);
  else fs.rmSync(XRAY_CONFIG, { force: true });
  let publicIp;
  if (settings.enableHy2) {
    publicIp = input.SERVER_IP || (offline ? settings.certDomain : await fetchPublicIp(settings.certDomain));
    checkCore({ ...SING, config: CLIENT_CONFIG }, buildHy2Client(settings, publicIp), env);
    // 首次签发由 Ferron 启动后执行。sing-box 的 run 等待两个文件就绪并检查配置。
    writePrivate(SING_CONFIG, JSON.stringify(settings.singBoxConfig, null, 2) + "\n");
  } else {
    for (const file of [CLIENT_CONFIG, SING_CONFIG]) fs.rmSync(file, { force: true });
  }
  const cfPort = settings.argoDomain ? parsePort(input.CFPORT, "CFPORT") : null;
  writeSubscription(buildLinks(settings, publicIp, input.CFIP, cfPort));
  const list = services(settings);
  generateScripts(list, { CF_API_TOKEN: input.CF_API_TOKEN, TUNNEL_TOKEN: settings.argoToken });
  log("[s6_services] 已生成 " + list.map(item => item.name).join(", "));
  if (args.includes("--generate-only")) return;

  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { void shutdown(sig); });
  for (const service of list) {
    service.env = env;
    service.run = path.join(SERVICE_DIR, service.name, "run");
    startService(service);
  }
}

module.exports = {
  buildConfig, buildLinks, buildFerronConfig, ferronRelease, buildHy2Client, singBoxRelease, findCertificate, xrayRelease,
  settingsFrom, cloudflaredRelease, services, generateScripts, parsePort, validUuid, getIdentity, genUuid, genPassword,
  readDownload, extractZip, extractTarGz, installBinary,
};

if (require.main === module) {
  main().catch((error) => {
    log(`[启动失败] ${error.message}`);
    process.exitCode = 1;
  });
}
