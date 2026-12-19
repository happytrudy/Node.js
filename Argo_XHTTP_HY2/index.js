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

// 必填。两组协议至少填写一组，双协议填写两组。
const REQUIRED = {
  CF_API_TOKEN: "",
  // Hysteria2
  HY2_PORT: "",
  CERT_DOMAIN: "",
  // Argo XHTTP
  ARGO_DOMAIN: "",
  ARGO_AUTH: "",
};

// 可选。环境变量优先，留空项由程序自动处理。
const OPTIONAL = {
  // Hysteria2
  HY2_PASSWORD: "",       // 直连密码，留空按主机名派生，建议设置随机强密码
  SERVER_IP: "",          // 直连地址，可填 IP 或域名，留空自动查询，失败时使用 CERT_DOMAIN
  HY2_UP_MBPS: "1000",    // 客户端 Brutal 上传速率，单位 Mbps，正整数
  HY2_DOWN_MBPS: "1000",  // 客户端 Brutal 下载速率，单位 Mbps，正整数

  // Caddy 与证书
  ACME_EMAIL: "",         // ACME 联系邮箱
  ACME_DIRECTORY_URL: "https://acme-v02.api.letsencrypt.org/directory", // 所有站点的 ACME 服务地址
  CADDY_HTTPS_PORT: "",   // HTTPS TCP 端口，默认跟随 HY2_PORT，仅隧道时为 443
  SITE_ROOT: "site",      // Caddy 和 HY2 共用的公开静态目录，相对路径以项目目录为准

  // Argo 与 XHTTP
  ARGO_PROTOCOL: "quic",  // 隧道传输协议，当前仅支持 quic
  ARGO_CONNECTIONS: "1",  // 隧道连接数，取值 1 到 4
  UUID: "",               // VLESS UUID v4，留空按主机名派生，建议设置随机值
  XHTTP_PORT: "8001",     // Xray 本机 TCP 端口，须与 Caddy HTTPS 端口不同
  XHTTP_PATH: "",         // XHTTP 请求路径，默认 /<UUID>-xhttp
  CFIP: "www.teamviewer.com", // XHTTP 订阅连接地址，可填 IP 或域名
  CFPORT: "443",          // XHTTP 订阅连接端口
};

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, ".tmp");
const MAX_BYTES = 100 * 1024 * 1024;
const CLOUDFLARED_BIN = path.join(DATA_DIR, "cf");
const CADDY_BIN = path.join(DATA_DIR, "cd");
const CADDYFILE_PATH = path.join(DATA_DIR, "Caddyfile");
const XRAY_BIN = path.join(DATA_DIR, "xy");
const XRAY_CONFIG = path.join(DATA_DIR, "xray.json");
const SING_BIN = path.join(DATA_DIR, "sb");
const SING_CONFIG = path.join(DATA_DIR, "sing-box.json");
const CLIENT_CONFIG = path.join(DATA_DIR, "hy2-client.json");
const URL_PATH = path.join(ROOT, "sub.txt");
const ARCHIVE_URL = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${process.arch === "arm64" ? "arm64" : "amd64"}`;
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
  if (!host || host.length > 253 || host.startsWith("*.") || host.endsWith(".")) {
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

function buildConfig(env, { filePath, uuid, hy2Password } = {}) {
  const fileRoot = path.resolve(filePath || value(env, "FILE_PATH", ".tmp"));
  const cfToken = value(env, "CF_API_TOKEN");
  const directoryUrl = value(env, "ACME_DIRECTORY_URL", OPTIONAL.ACME_DIRECTORY_URL);
  const hy2Port = parsePort(value(env, "HY2_PORT"), "HY2_PORT", { optional: true });
  const argoPort = parsePort(value(env, "XHTTP_PORT", value(env, "ARGO_PORT", OPTIONAL.XHTTP_PORT)), "XHTTP_PORT");
  const caddyHttpsPort = parsePort(value(env, "CADDY_HTTPS_PORT") || hy2Port || "443", "CADDY_HTTPS_PORT");
  const argoDomain = value(env, "ARGO_DOMAIN").toLowerCase();
  const argoToken = value(env, "ARGO_AUTH");
  if (Boolean(argoDomain) !== Boolean(argoToken)) throw new Error("ARGO_DOMAIN and ARGO_AUTH must be set together");
  const enableHy2 = hy2Port !== null;
  const enableArgo = Boolean(argoDomain && argoToken);
  if (!enableHy2 && !enableArgo) throw new Error("Set HY2_PORT and/or both ARGO_DOMAIN and ARGO_AUTH");
  if (enableArgo && caddyHttpsPort === argoPort) {
    throw new Error("CADDY_HTTPS_PORT is the Caddy HTTPS listener and XHTTP_PORT is the Xray backend. They must use different TCP ports.");
  }
  if (!cfToken) throw new Error("DNS-01 requires CF_API_TOKEN with Zone:Read and DNS:Edit permissions");
  if (enableArgo) validateDnsName(argoDomain, "ARGO_DOMAIN");
  const certDomain = enableHy2 ? validateDnsName(value(env, "CERT_DOMAIN"), "CERT_DOMAIN") : "";

  let clientUuid = uuid || value(env, "UUID") || crypto.randomUUID();
  if (!validUuid(clientUuid)) throw new Error("UUID must be a valid UUID v4");
  clientUuid = clientUuid.toLowerCase();
  const password = hy2Password || value(env, "HY2_PASSWORD") || crypto.randomBytes(24).toString("base64url");
  if (enableHy2 && /[\r\n]/.test(password)) throw new Error("HY2_PASSWORD must not contain newlines");

  const xhttpPath = value(env, "XHTTP_PATH") || `/${clientUuid}-xhttp`;
  const certDir = path.join(fileRoot, "certificates");
  const tlsDir = path.join(fileRoot, "hy2-tls");
  let directory;
  try { directory = new URL(directoryUrl); } catch { throw new Error("ACME_DIRECTORY_URL must be an absolute URL"); }
  if (directory.protocol !== "https:") throw new Error("ACME_DIRECTORY_URL must use HTTPS");
  const acmeEmail = value(env, "ACME_EMAIL");
  if (acmeEmail && !/^[^\s@{}"]+@[^\s@{}"]+$/.test(acmeEmail)) throw new Error("Invalid ACME_EMAIL");
  const xrayConfig = { inbounds: [], outbounds: [{ protocol: "freedom" }] };
  if (enableArgo) {
    if (!xhttpPath.startsWith("/") || /[\s?#*{}"`\\]/.test(xhttpPath)) throw new Error("XHTTP_PATH must start with / and contain no whitespace, query, fragment, wildcard, or Caddyfile delimiters");
    const argoProtocol = value(env, "ARGO_PROTOCOL", "quic").toLowerCase();
    if (argoProtocol !== "quic") throw new Error("ARGO_PROTOCOL must be quic");
    const argoConnections = Number(value(env, "ARGO_CONNECTIONS", "1"));
    if (!Number.isInteger(argoConnections) || argoConnections < 1 || argoConnections > 4) throw new Error("ARGO_CONNECTIONS must be an integer from 1 to 4");
    xrayConfig.inbounds.push({
      listen: "127.0.0.1", port: argoPort, protocol: "vless",
      settings: { clients: [{ id: clientUuid }], decryption: "none" },
      streamSettings: { network: "xhttp", security: "none", xhttpSettings: { path: xhttpPath, mode: "auto" } },
    });
  }
  const siteRoot = path.resolve(ROOT, value(env, "SITE_ROOT") || value(env, "ARGO_SITE_ROOT") || "site");
  const singBoxConfig = enableHy2 ? {
    inbounds: [{
      type: "hysteria2", tag: "hy2-in", listen: "::", listen_port: hy2Port,
      users: [{ password }],
      ignore_client_bandwidth: false,
      masquerade: { type: "file", directory: siteRoot },
      tls: {
        enabled: true, alpn: ["h3"],
        certificate_path: path.join(tlsDir, "fullchain.pem"),
        key_path: path.join(tlsDir, "privkey.pem"),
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
    tlsDir, acmeEmail, directoryUrl: directory.href,
    hy2Port, argoPort, argoDomain, caddyHttpsPort, certDomain, certDir, xhttpPath,
    siteDomains: [...new Set([certDomain, argoDomain].filter(Boolean))],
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

function buildCaddyfile(settings) {
  const quote = (input) => JSON.stringify(String(input));
  const lines = [
    "{",
    "\tadmin off",
    "\tauto_https disable_redirects",
    `\tacme_ca ${quote(settings.directoryUrl)}`,
    ...(settings.acmeEmail ? [`\temail ${quote(settings.acmeEmail)}`] : []),
    "\tstorage file_system {",
    `\t\troot ${quote(settings.certDir)}`,
    "\t}",
    "\tacme_dns cloudflare {env.CADDY_CF_API_TOKEN}",
    "\tservers {",
    "\t\tprotocols h1 h2",
    "\t}",
    "}",
    `${settings.siteDomains.map((domain) => `https://${domain}:${settings.caddyHttpsPort}`).join(", ")} {`,
  ];
  if (settings.enableArgo) {
    const basePath = settings.xhttpPath.replace(/\/+$/, "");
    lines.push(
      `\t@xhttp path ${quote(settings.xhttpPath)} ${quote(`${basePath}/*`)}`,
      "\thandle @xhttp {",
      `\t\treverse_proxy 127.0.0.1:${settings.argoPort} {`,
      "\t\t\tflush_interval -1",
      "\t\t}",
      "\t}",
    );
  }
  lines.push("\thandle {", `\t\troot * ${quote(settings.siteRoot)}`, "\t\tfile_server", "\t}", "}");
  return `${lines.join("\n")}\n`;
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

async function ensureStandalone(bin, url, validate = () => {}) {
  const name = path.basename(bin);
  if (fs.existsSync(bin)) {
    try {
      checkRuntime(bin);
      fs.chmodSync(bin, 0o700);
      validate(bin);
      return;
    } catch (error) { log(`[${name}] ${error.message}，重新下载`); }
  }
  installBinary(bin, await download(url, name), validate);
}

async function ensureCaddy() {
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const query = new URLSearchParams({ os: "linux", arch, p: "github.com/caddy-dns/cloudflare" });
  await ensureStandalone(CADDY_BIN, `https://caddyserver.com/api/download?${query}`, (file) => {
    const modules = execFileSync(file, ["list-modules"], { encoding: "utf8", timeout: 30000 });
    if (!modules.split(/\r?\n/).includes("dns.providers.cloudflare")) {
      throw new Error("Caddy 缺少 Cloudflare DNS-01 模块");
    }
  });
}

function checkCaddy(settings, env) {
  const caddyfile = buildCaddyfile(settings);
  writePrivate(CADDYFILE_PATH, caddyfile);
  execFileSync(CADDY_BIN, ["validate", "--config", CADDYFILE_PATH, "--adapter", "caddyfile"], {
    stdio: "inherit", timeout: 30000,
    env,
  });
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
}

function writePrivate(file, contents) {
  fs.writeFileSync(file, contents, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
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
  for await (const chunk of response) {
    if (bytes + chunk.length > MAX_BYTES) throw new Error(`${name} 下载超过 100 MiB`);
    if (buffer) {
      if (bytes + chunk.length > length) throw new Error(`${name} 下载长度不符`);
      chunk.copy(buffer, bytes);
    } else chunks.push(chunk);
    if (hash) hash.update(chunk);
    bytes += chunk.length;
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
  const url = new URL(asset.browser_download_url);
  if (url.origin !== "https://github.com" || !url.pathname.startsWith(`/${repo}/releases/download/`)) {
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

async function ensureCore(core, env) {
  const name = path.basename(core.bin);
  function versionOf(bin) {
    const output = execFileSync(bin, ["version"], { encoding: "utf8", timeout: 10000, env });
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
  try {
    const { url, sha256, version, member } = core.release(await fetchLatestRelease(core.repo));
    if (installed === version) return;
    log(`[下载] ${name} ${version}`);
    const archive = await download(url, name, sha256);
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
  let best;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    let candidate;
    if (entry.isDirectory()) {
      candidate = findCertificate(file, domain, now);
    } else if (entry.isFile() && entry.name === `${domain}.crt`) {
      try {
        const chain = fs.readFileSync(file);
        const cert = new crypto.X509Certificate(chain);
        const expires = Date.parse(cert.validTo);
        if (Date.parse(cert.validFrom) > now || expires <= now || !cert.checkHost(domain)) continue;
        const key = fs.readFileSync(path.join(dir, `${domain}.key`));
        if (!cert.checkPrivateKey(crypto.createPrivateKey(key))) continue;
        candidate = { chain, key, expires };
      } catch (error) {
        // Caddy may still be writing one half of a new pair.
        if (error.code === "EACCES" || error.code === "EPERM") throw error;
      }
    }
    if (candidate && (!best || candidate.expires > best.expires)) best = candidate;
  }
  return best;
}

function syncCertificate({ certDir, certDomain, tlsDir }, pair = findCertificate(certDir, certDomain)) {
  if (!pair) return false;
  let current;
  try {
    current = fs.readlinkSync(tlsDir);
    if (fs.readFileSync(path.join(tlsDir, "fullchain.pem")).equals(pair.chain) &&
        fs.readFileSync(path.join(tlsDir, "privkey.pem")).equals(pair.key)) return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  // Publish a complete pair with one rename. sing-box always reads the same two paths.
  const next = current === "hy2-tls-a" ? "hy2-tls-b" : "hy2-tls-a";
  const dir = path.join(path.dirname(tlsDir), next);
  ensurePrivateDir(dir);
  writePrivate(path.join(dir, "fullchain.pem"), pair.chain);
  writePrivate(path.join(dir, "privkey.pem"), pair.key);
  fs.rmSync(`${tlsDir}.next`, { force: true });
  fs.symlinkSync(next, `${tlsDir}.next`);
  fs.renameSync(`${tlsDir}.next`, tlsDir);
  log(`[证书] 已同步 ${certDomain}，有效期至 ${new Date(pair.expires).toISOString()}`);
  return true;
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
  const { bin, args, env } = service;
  const name = path.basename(bin);
  const lines = bin === CLOUDFLARED_BIN;
  const child = spawn(bin, args, {
    stdio: lines ? ["ignore", "ignore", "pipe"] : ["ignore", "inherit", "inherit"], env,
  });
  service.child = child;
  children.add(child);
  attachLogs(child, name, { lines });
  child.once("close", (code, signal) => {
    children.delete(child);
    service.child = null;
    if (stopping) return;
    log(`[警告] ${name} 已退出（code=${code}, signal=${signal}），3 秒后重启`);
    scheduleRetry(() => startService(service), 3000, name);
  });
}

function refreshCertificate(settings, service, check = checkCore, start = startService) {
  const pair = findCertificate(settings.certDir, settings.certDomain);
  if (!pair) return false;
  syncCertificate(settings, pair);
  const generation = crypto.createHash("sha256").update(pair.chain).update(pair.key).digest("hex");
  if (generation === service.generation) return true;
  check(SING, settings.singBoxConfig, service.env);
  if (!service.generation) {
    start(service);
    log(`[sing-box] 已启用 Hysteria2 UDP ${settings.hy2Port}`);
  } else if (service.child) {
    if (!service.child.kill("SIGHUP")) throw new Error("sing-box 重载信号发送失败");
    log("[sing-box] 证书已更新，已发送 SIGHUP");
  }
  // If the child exited, its scheduled restart will read the new pair.
  service.generation = generation;
  return true;
}

function watchCertificate(settings, service) {
  let attempts = 0;
  function refresh() {
    if (stopping) return;
    let ready = false;
    try {
      ready = refreshCertificate(settings, service);
      if (ready) attempts = 0;
      else if (attempts++ % 12 === 0) log(`[证书] 等待 Caddy 为 ${settings.certDomain} 生成有效证书与私钥`);
    } catch (error) {
      log(`[证书] ${error.message}，稍后重试`);
    }
    scheduleRetry(refresh, ready ? 60000 : 5000, "证书");
  }
  refresh();
}

function spawnTunnel(settings, env) {
  const args = [
    "tunnel", "--no-autoupdate", "--retries", "5", "--grace-period", "1s",
    "--protocol", settings.argoProtocol, "--ha-connections", String(settings.argoConnections), "run",
  ];
  log("启动 Cloudflare 固定隧道（QUIC）...");
  startService({ bin: CLOUDFLARED_BIN, args, env: { ...env, TUNNEL_TOKEN: settings.argoToken } });
}

function buildLinks(settings, publicIp, cfIp, cfPort) {
  const links = [];
  if (settings.enableHy2) {
    const query = new URLSearchParams({ sni: settings.certDomain, insecure: "0" });
    links.push(`hysteria2://${encodeURIComponent(settings.hy2Password)}@${uriHost(publicIp)}:${settings.hy2Port}?${query}#Hysteria2`);
  }
  if (settings.enableArgo) {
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
    try { child.kill("SIGTERM"); } catch {}
  }
  await Promise.race([Promise.all(closed), sleep(5000)]);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }
  process.exit(0);
}

async function main() {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
    throw new Error("仅支持 Linux amd64/arm64");
  }
  const input = { ...REQUIRED, ...OPTIONAL, ...process.env };
  const identity = getIdentity();
  const settings = buildConfig(input, {
    filePath: DATA_DIR,
    uuid: value(input, "UUID") || identity.uuid,
    hy2Password: value(input, "HY2_PASSWORD") || identity.password,
  });
  const env = { ...process.env };
  for (const key of ["CF_API_TOKEN", "ARGO_AUTH", "HY2_PASSWORD", "UUID", "CADDY_CF_API_TOKEN", "TUNNEL_TOKEN"]) delete env[key];
  const caddyEnv = { ...env, CADDY_CF_API_TOKEN: value(input, "CF_API_TOKEN") };
  ensurePrivateDir(DATA_DIR);
  ensurePrivateDir(settings.certDir);
  migrateBinary(CADDY_BIN, "caddy");
  if (settings.enableArgo) {
    migrateBinary(XRAY_BIN, "xray");
    migrateBinary(CLOUDFLARED_BIN, "cloudflared");
  }
  if (settings.enableHy2) migrateBinary(SING_BIN, "sing-box");
  if (settings.enableArgo) await ensureCore(XRAY, env);
  if (settings.enableHy2) await ensureCore(SING, env);
  if (settings.enableArgo) await ensureStandalone(CLOUDFLARED_BIN, ARCHIVE_URL);
  const publicIp = settings.enableHy2 ? value(input, "SERVER_IP") || await fetchPublicIp(settings.certDomain) : "";
  const cfPort = settings.enableArgo ? parsePort(input.CFPORT, "CFPORT") : null;
  const links = buildLinks(settings, publicIp, value(input, "CFIP"), cfPort);

  await ensureCaddy();
  checkCaddy(settings, caddyEnv);
  if (settings.enableArgo) checkCore(XRAY, settings.xrayConfig, env);
  if (settings.enableHy2) {
    checkCore({ ...SING, config: CLIENT_CONFIG }, buildHy2Client(settings, publicIp), env);
    log(`[sing-box] 客户端出站配置已写入 ${CLIENT_CONFIG}`);
  } else {
    fs.rmSync(CLIENT_CONFIG, { force: true });
  }
  if (settings.enableArgo) log(`[Xray] VLESS + XHTTP 回源 127.0.0.1:${settings.argoPort}`);
  log(`[Caddy] HTTPS https://${settings.siteDomains[0]}:${settings.caddyHttpsPort}（HTTP/1.1、HTTP/2 TCP）；目录 ${settings.siteRoot}`);
  if (settings.enableArgo) {
    log(`[Cloudflare] 全路径回源 https://127.0.0.1:${settings.caddyHttpsPort}，HTTP2 Origin 已启用`);
    log(`[Cloudflare] Origin Server Name 使用 ${settings.siteDomains.join("、")} 中与回源域名匹配的域名`);
  }
  writeSubscription(links);

  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  startService({ bin: CADDY_BIN, args: ["run", "--config", CADDYFILE_PATH, "--adapter", "caddyfile"], env: caddyEnv });
  if (settings.enableArgo) startService({ bin: XRAY_BIN, args: ["run", "-c", XRAY_CONFIG], env });
  if (settings.enableHy2) watchCertificate(settings, { bin: SING_BIN, args: ["run", "-c", SING_CONFIG], env });
  if (settings.enableArgo) spawnTunnel(settings, env);
  process.stdin.resume();
}

module.exports = {
  buildConfig, buildLinks, buildCaddyfile, buildHy2Client, singBoxRelease, refreshCertificate, xrayRelease,
  syncCertificate, parsePort, validUuid, getIdentity, genUuid, genPassword,
  readDownload, extractZip, extractTarGz, installBinary,
};

if (require.main === module) {
  main().catch((error) => {
    log(`[启动失败] ${error.message}`);
    process.exitCode = 1;
  });
}
