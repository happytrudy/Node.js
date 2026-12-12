"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const https = require("node:https");
const readline = require("node:readline");
const { pipeline } = require("node:stream/promises");
const { spawn, execFileSync } = require("node:child_process");

const DEFAULTS = {
  HY2_PORT: "",
  HY2_PASSWORD: "",
  CERT_DOMAIN: "",
  CF_API_TOKEN: "",
  ACME_EMAIL: "",
  ACME_DIRECTORY_URL: "https://acme-v02.api.letsencrypt.org/directory",
  ARGO_DOMAIN: "",
  ARGO_AUTH: "",
  ARGO_PROTOCOL: "quic",
  ARGO_CONNECTIONS: "1",
  UUID: "",
  XHTTP_PORT: "8001",
  XHTTP_PATH: "",
  CADDY_HTTPS_PORT: "",
  SITE_ROOT: "site",
  CFIP: "www.teamviewer.com",
  CFPORT: "443",
  SERVER_IP: "",
};

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, ".tmp");
const CLOUDFLARED_BIN = path.join(DATA_DIR, "cloudflared");
const CADDY_BIN = path.join(DATA_DIR, "caddy");
const CADDYFILE_PATH = path.join(DATA_DIR, "Caddyfile");
const XRAY_BIN = path.join(DATA_DIR, "xray");
const XRAY_CONFIG = path.join(DATA_DIR, "xray.json");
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
  const directoryUrl = value(env, "ACME_DIRECTORY_URL", DEFAULTS.ACME_DIRECTORY_URL);
  const hy2Port = parsePort(value(env, "HY2_PORT"), "HY2_PORT", { optional: true });
  const argoPort = parsePort(value(env, "XHTTP_PORT", value(env, "ARGO_PORT", "8001")), "XHTTP_PORT");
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
  if (enableHy2) {
    xrayConfig.inbounds.push({
      tag: "hy2-in", listen: "::", port: hy2Port, protocol: "hysteria",
      settings: { version: 2, users: [{ auth: password }] },
      streamSettings: {
        network: "hysteria", hysteriaSettings: { version: 2 }, security: "tls",
        tlsSettings: {
          alpn: ["h3"],
          certificates: [{
            certificateFile: path.join(tlsDir, "fullchain.pem"),
            keyFile: path.join(tlsDir, "privkey.pem"),
            oneTimeLoading: false,
          }],
        },
      },
    });
  }
  return {
    xrayConfig, uuid: clientUuid, hy2Password: password, enableHy2, enableArgo,
    tlsDir, acmeEmail, directoryUrl: directory.href,
    hy2Port, argoPort, argoDomain, caddyHttpsPort, certDomain, certDir, xhttpPath,
    siteDomains: [...new Set([certDomain, argoDomain].filter(Boolean))],
    siteRoot: path.resolve(ROOT, value(env, "SITE_ROOT") || value(env, "ARGO_SITE_ROOT") || "site"),
    argoToken, argoProtocol: value(env, "ARGO_PROTOCOL", "quic").toLowerCase(),
    argoConnections: Number(value(env, "ARGO_CONNECTIONS", "1")),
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
      headers: { "User-Agent": "Argo_XHTTP_TUIC", Accept: "application/vnd.github+json" },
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

async function ensureCaddy() {
  if (!fs.existsSync(CADDY_BIN)) {
    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    const release = await fetchLatestRelease("caddyserver/caddy");
    const asset = release.assets.find(item => item.name.endsWith(`_linux_${arch}.tar.gz`));
    if (!asset) throw new Error(`Caddy Release 未提供 Linux ${arch} 压缩包`);
    const archive = `${CADDY_BIN}.tar.gz`;
    try {
      await download(asset.browser_download_url, archive);
      execFileSync("tar", ["--no-same-owner", "-xzf", archive, "-C", DATA_DIR, "caddy"], { stdio: "ignore" });
      fs.chmodSync(CADDY_BIN, 0o700);
    } finally {
      fs.rmSync(archive, { force: true });
    }
  }
  const modules = execFileSync(CADDY_BIN, ["list-modules"], { encoding: "utf8" });
  if (!modules.split(/\r?\n/).includes("dns.providers.cloudflare")) {
    log("为 Caddy 安装 Cloudflare DNS-01 模块...");
    execFileSync(CADDY_BIN, ["add-package", "github.com/caddy-dns/cloudflare"], {
      stdio: "inherit", timeout: 10 * 60 * 1000,
    });
  }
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
    https.get(url, { timeout: 4000, headers: { "User-Agent": "Argo_XHTTP_TUIC" } }, (response) => {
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

async function download(url, target, sha256, remaining = 8) {
  const response = await new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "Argo_XHTTP_TUIC" } }, resolve);
    request.on("error", reject);
    request.setTimeout(30000, () => request.destroy(new Error("下载超时")));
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

function xrayRelease(release, arch = process.arch) {
  const name = arch === "arm64" ? "Xray-linux-arm64-v8a.zip" : "Xray-linux-64.zip";
  const asset = release.assets.find(item => item.name === name);
  if (!asset || release.draft || release.prerelease || !release.tag_name) throw new Error(`Xray 正式版中找不到 ${name}`);
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest);
  if (!digest) throw new Error(`${name} 缺少有效的 SHA-256 摘要`);
  const url = new URL(asset.browser_download_url);
  if (url.origin !== "https://github.com" || !url.pathname.startsWith("/XTLS/Xray-core/releases/download/")) {
    throw new Error("Xray 下载地址无效");
  }
  return { url: url.href, version: release.tag_name.replace(/^v/, ""), sha256: digest[1].toLowerCase() };
}

function xrayVersion(bin, env) {
  const output = execFileSync(bin, ["version"], { encoding: "utf8", timeout: 10000, env });
  const version = /^Xray\s+(\S+)/m.exec(output)?.[1];
  if (!version) throw new Error("无法识别 Xray 版本");
  return version;
}

async function ensureXray(env) {
  let installed;
  if (fs.existsSync(XRAY_BIN)) {
    fs.chmodSync(XRAY_BIN, 0o700);
    try { installed = xrayVersion(XRAY_BIN, env); }
    catch { log("[Xray] 本地程序不可用，尝试重新下载"); }
  }
  try {
    const { url, sha256, version } = xrayRelease(await fetchLatestRelease("XTLS/Xray-core"));
    if (installed === version) {
      log(`[Xray] 已是最新正式版 ${version}`);
      return;
    }
    log(`[下载] Xray ${version}`);
    const temp = fs.mkdtempSync(path.join(DATA_DIR, "xray-"));
    const archive = path.join(temp, "xray.zip");
    try {
      await download(url, archive, sha256);
      execFileSync("unzip", ["-q", archive, "xray", "-d", temp]);
      const candidate = path.join(temp, "xray");
      fs.chmodSync(candidate, 0o700);
      if (xrayVersion(candidate, env) !== version) throw new Error("Xray 版本与发布记录不符");
      fs.renameSync(candidate, XRAY_BIN);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  } catch (error) {
    if (!installed) throw error;
    log(`[Xray] 更新失败，继续使用本地 ${installed}：${error.message}`);
  }
}

function checkXray(config, env) {
  const temp = path.join(DATA_DIR, "xray.part.json");
  try {
    writePrivate(temp, `${JSON.stringify(config, null, 2)}\n`);
    execFileSync(XRAY_BIN, ["run", "-test", "-c", temp], { stdio: "inherit", timeout: 30000, env });
    fs.renameSync(temp, XRAY_CONFIG);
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

function syncCertificate({ certDir, certDomain, tlsDir }) {
  const pair = findCertificate(certDir, certDomain);
  if (!pair) return false;
  let current;
  try {
    current = fs.readlinkSync(tlsDir);
    if (fs.readFileSync(path.join(tlsDir, "fullchain.pem")).equals(pair.chain) &&
        fs.readFileSync(path.join(tlsDir, "privkey.pem")).equals(pair.key)) return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  // Publish a complete pair with one rename. Xray always reads the same two paths.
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
    if (service.reloading) {
      service.reloading = false;
      startService(service);
      return;
    }
    log(`[警告] ${name} 已退出（code=${code}, signal=${signal}），3 秒后重启`);
    scheduleRetry(() => startService(service), 3000, name);
  });
}

function watchCertificate(settings, service, active) {
  let attempts = 0;
  function refresh() {
    if (stopping) return;
    try {
      if (syncCertificate(settings)) {
        if (!active) {
          checkXray(settings.xrayConfig, service.env);
          if (service.child) {
            service.reloading = true;
            service.child.kill("SIGTERM");
          } else if (!settings.enableArgo) {
            startService(service);
          }
          // A crashed XHTTP process already has a retry scheduled with the new config.
          active = true;
          log(`[Xray] 已启用 Hysteria2 UDP ${settings.hy2Port}`);
        }
        attempts = 0;
      } else if (attempts++ % 12 === 0) {
        log(`[证书] 等待 Caddy 为 ${settings.certDomain} 生成有效证书与私钥`);
      }
    } catch (error) {
      log(`[证书] ${error.message}，稍后重试`);
    }
    scheduleRetry(refresh, active ? 60000 : 5000, "证书");
  }
  scheduleRetry(refresh, active ? 60000 : 5000, "证书");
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
  const input = { ...DEFAULTS, ...process.env };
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
  await ensureXray(env);
  if (settings.enableArgo && !fs.existsSync(CLOUDFLARED_BIN)) await download(ARCHIVE_URL, CLOUDFLARED_BIN);
  const publicIp = settings.enableHy2 ? value(input, "SERVER_IP") || await fetchPublicIp(settings.certDomain) : "";
  const links = buildLinks(settings, publicIp, value(input, "CFIP"), parsePort(input.CFPORT, "CFPORT"));

  await ensureCaddy();
  checkCaddy(settings, caddyEnv);
  const xray = { bin: XRAY_BIN, args: ["run", "-c", XRAY_CONFIG], env };
  const ready = !settings.enableHy2 || syncCertificate(settings);
  if (ready) {
    checkXray(settings.xrayConfig, env);
  } else if (settings.enableArgo) {
    const { inbounds, outbounds } = settings.xrayConfig;
    checkXray({ inbounds: inbounds.filter(inbound => inbound.protocol === "vless"), outbounds }, env);
  }
  if (settings.enableHy2) {
    log(ready ? `[Xray] Hysteria2 UDP ${settings.hy2Port}` : `[证书] 等待 Caddy 签发 ${settings.certDomain}，暂缓启动 Hysteria2`);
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
  if (ready || settings.enableArgo) startService(xray);
  if (settings.enableHy2) watchCertificate(settings, xray, ready);
  if (settings.enableArgo) spawnTunnel(settings, env);
  process.stdin.resume();
}

module.exports = { buildConfig, buildLinks, buildCaddyfile, xrayRelease, syncCertificate, parsePort, validUuid, getIdentity, genUuid, genPassword };

if (require.main === module) {
  main().catch((error) => {
    log(`[启动失败] ${error.message}`);
    process.exitCode = 1;
  });
}
