"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");
const http = require("node:http");
const { pipeline } = require("node:stream/promises");
const { spawn, execFileSync } = require("node:child_process");

const REQUIRED = { CERT_DOMAIN: "", CF_API_TOKEN: "", QUIC_PORT: "" };
const ROOT = __dirname;
const DATA = path.join(ROOT, ".tmp");
const REPO = "Christopher-Schulze/QuicFuscate";
const RELEASE = "v0.6.1";
const children = new Set();
let stopping = false;
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function buildConfig(env) {
  const domain = String(env.CERT_DOMAIN || "").trim().toLowerCase();
  if (domain.length > 253 || !domain.includes(".") || domain.split(".").some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error("CERT_DOMAIN 必须是具体域名");
  const port = String(env.QUIC_PORT || "").trim();
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("QUIC_PORT 必须为 1–65535");
  if (!String(env.CF_API_TOKEN || "").trim()) throw new Error("缺少 CF_API_TOKEN");
  return { domain, port: Number(port), token: env.CF_API_TOKEN };
}

function serverConfig(config) {
  return `[engine]
mode = "server"
[connection]
remote = "${config.domain}:${config.port}"
idle_timeout_ms = 60000
[stealth]
mode = "dynamic"
dynamic_wire_image = "performance"
[fec]
mode = "auto"
initial_mode = "auto"
enable_partial = true
enable_pid = true
enable_hysteresis = true
enable_kalman = true
stream_every = 3
[transport]
cc_algorithm = "bbr3"
mtu = 1280
max_udp_payload = 1232
pmtu_min_mtu = 1200
pmtu_max_mtu = 1232
max_idle_timeout = 60000
initial_rtt_ms = 200
enable_pacing = true
[interface]
type = "tun"
tun_name = "qfserver0"
tun_mtu = 1280
`;
}

function caddyConfig(config) {
  return {
    admin: { disabled: true },
    storage: { module: "file_system", root: path.join(DATA, "certificates") },
    apps: {
      tls: { automation: { policies: [{ subjects: [config.domain], issuers: [{
        module: "acme", challenges: { dns: { provider: { name: "cloudflare", api_token: "{env.CF_API_TOKEN}" } } },
      }] }] } },
      http: { servers: { web: {
        listen: [`:${config.port}`], protocols: ["h1", "h2"],
        automatic_https: { disable_redirects: true },
        routes: [{ match: [{ host: [config.domain] }], handle: [{ handler: "static_response", body: "OK\n" }], terminal: true }],
      } } },
    },
  };
}

function writePrivate(file, contents) {
  fs.writeFileSync(file, contents, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

async function request(url, redirects = 0) {
  if (redirects > 6 || new URL(url).protocol !== "https:") throw new Error("无效下载地址");
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": "QuicFuscat-launcher", Accept: "application/vnd.github+json" } }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        resolve(request(new URL(response.headers.location, url).href, redirects + 1));
      } else if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`下载 HTTP ${response.statusCode}`));
      } else resolve(response);
    });
    req.setTimeout(60000, () => req.destroy(new Error("下载超时")));
    req.on("error", reject);
  });
}

async function download(url, destination, digest) {
  const temporary = destination + ".part";
  try {
    await pipeline(await request(url), fs.createWriteStream(temporary, { mode: 0o600 }));
    if (digest) {
      const hash = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(temporary)) hash.update(chunk);
      if (`sha256:${hash.digest("hex")}` !== digest) throw new Error("发行包 SHA-256 校验失败");
    }
    fs.renameSync(temporary, destination);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function selectAsset(assets, arch) {
  const expression = arch === "arm64"
    ? /^quicfuscate-server-bundle-linux-arm64-.*\.tar\.gz$/
    : /^quicfuscate-server-bundle-(?:linux-(?:amd64|x86_64)-)?\d.*\.tar\.gz$/;
  const asset = assets.find(item => expression.test(item.name));
  if (!asset || !/^sha256:[a-f0-9]{64}$/.test(asset.digest || "")) throw new Error("官方发行包或 SHA-256 缺失");
  if (!asset.browser_download_url.startsWith(`https://github.com/${REPO}/releases/download/${RELEASE}/`)) throw new Error("非官方发行地址");
  return asset;
}

async function install() {
  const bundle = path.join(DATA, "release");
  const binary = path.join(bundle, "bin", "quicfuscate");
  if (!fs.existsSync(binary)) {
    let raw = "";
    for await (const chunk of await request(`https://api.github.com/repos/${REPO}/releases/tags/${RELEASE}`)) raw += chunk;
    const asset = selectAsset(JSON.parse(raw).assets, process.arch);
    const archive = path.join(DATA, "server.tar.gz");
    await download(asset.browser_download_url, archive, asset.digest);
    const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).trim().split("\n");
    if (entries.some(entry => entry.startsWith("/") || entry.split("/").includes(".."))) throw new Error("不安全的发行包路径");
    const stage = fs.mkdtempSync(path.join(DATA, "unpack-"));
    try {
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", stage, "--no-same-owner"]);
      fs.renameSync(stage, bundle);
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 10000 }).trim();
  if (version !== `quicfuscate ${RELEASE.slice(1)}`) throw new Error(`内核版本不匹配，${version}`);
  console.log(version);
  const caddy = path.join(DATA, "caddy");
  if (!fs.existsSync(caddy)) {
    const candidate = caddy + ".new";
    await download(`https://caddyserver.com/api/download?os=linux&arch=${process.arch === "arm64" ? "arm64" : "amd64"}&p=github.com%2Fcaddy-dns%2Fcloudflare`, candidate);
    fs.chmodSync(candidate, 0o700);
    execFileSync(candidate, ["version"], { timeout: 10000 });
    fs.renameSync(candidate, caddy);
  }
  if (!execFileSync(caddy, ["list-modules"], { encoding: "utf8", timeout: 10000 }).includes("dns.providers.cloudflare")) throw new Error("Caddy 缺少 Cloudflare 模块");
  return { binary, caddy, bundle };
}

function findCertificate(directory, domain, now = Date.now()) {
  if (!fs.existsSync(directory)) return null;
  let best = null;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    let pair;
    if (entry.isDirectory()) pair = findCertificate(file, domain, now);
    else if (entry.isFile() && entry.name === domain + ".crt") {
      try {
        const chain = fs.readFileSync(file);
        const key = fs.readFileSync(path.join(directory, domain + ".key"));
        const cert = new crypto.X509Certificate(chain);
        if (cert.checkHost(domain) && Date.parse(cert.validFrom) <= now && Date.parse(cert.validTo) > now && cert.checkPrivateKey(crypto.createPrivateKey(key))) {
          pair = { chain, key, expires: Date.parse(cert.validTo) };
        }
      } catch (error) {
        if (["EACCES", "EPERM"].includes(error.code)) throw error;
      }
    }
    if (pair && (!best || pair.expires > best.expires)) best = pair;
  }
  return best;
}

function publishCertificate(pair) {
  let previous;
  try { previous = fs.readlinkSync(path.join(DATA, "tls")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const generation = fs.mkdtempSync(path.join(DATA, "tls-"));
  writePrivate(path.join(generation, "cert.pem"), pair.chain);
  writePrivate(path.join(generation, "key.pem"), pair.key);
  const next = path.join(DATA, "tls.next");
  fs.rmSync(next, { force: true });
  fs.symlinkSync(path.basename(generation), next);
  fs.renameSync(next, path.join(DATA, "tls"));
  if (previous && /^tls-[a-zA-Z0-9]+$/.test(previous)) fs.rmSync(path.join(DATA, previous), { recursive: true, force: true });
}

function run(binary, args, env = process.env) {
  const child = spawn(binary, args, { stdio: "inherit", env });
  children.add(child);
  child.on("error", error => { console.error(error.message); process.exitCode = 1; stopping = true; });
  child.on("exit", () => children.delete(child));
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  try { await exited; } finally { clearTimeout(timer); }
}

function adminRequest(port, route, body, session) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method: "POST", headers: {
      "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), Origin: `http://127.0.0.1:${port}`,
      ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
    } }, response => {
      let raw = "";
      response.on("data", chunk => raw += chunk);
      response.on("end", () => {
        try {
          const data = JSON.parse(raw);
          if (response.statusCode !== 200 || data.success === false) throw new Error(`管理 API HTTP ${response.statusCode}，${data.message || data.error || "请求失败"}`);
          resolve({ data, cookie: response.headers["set-cookie"]?.[0]?.split(";")[0], csrf: response.headers["x-csrf-token"] });
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("管理 API 超时")));
    req.on("error", reject);
    req.end(payload);
  });
}

async function issueClient(config, password, port) {
  const login = await adminRequest(port, "/api/login", { username: "admin", password });
  const issued = await adminRequest(port, "/api/qkey", { name: "v2rayN", port: config.port, stealth: "dynamic", fec: "auto" }, login);
  const qkey = issued.data.data?.qkey;
  if (typeof qkey !== "string" || !qkey.startsWith("QKey-")) throw new Error("管理 API 未返回有效 QKey");
  writePrivate(path.join(ROOT, "client.json"), JSON.stringify({ remote: `${config.domain}:${config.port}`, qkey }, null, 2) + "\n");
  console.log("已生成 client.json，可导入本项目适配的 v2rayN 自定义 QuicFuscate 内核。请勿公开此文件。");
}

async function main() {
  process.umask(0o077);
  const config = buildConfig({ ...REQUIRED, ...process.env });
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("仅支持 Linux amd64/arm64，官方内核需要 glibc");
  fs.accessSync("/dev/net/tun", fs.constants.R_OK | fs.constants.W_OK);
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  const cores = await install();
  const configFile = path.join(DATA, "server.toml");
  const caddyFile = path.join(DATA, "caddy.json");
  writePrivate(configFile, serverConfig(config));
  writePrivate(caddyFile, JSON.stringify(caddyConfig(config)));
  const passwordFile = path.join(DATA, "admin-password");
  if (!fs.existsSync(passwordFile)) writePrivate(passwordFile, crypto.randomBytes(32).toString("hex"));
  const password = fs.readFileSync(passwordFile, "utf8").trim();
  const adminPort = config.port === 19090 ? 19091 : 19090;
  const caddy = run(cores.caddy, ["run", "--config", caddyFile], { ...process.env, CF_API_TOKEN: config.token });
  let server;
  let fingerprint;
  const startServer = () => run(cores.binary, ["server", "--listen", `0.0.0.0:${config.port}`,
    "--cert", path.join(DATA, "tls", "cert.pem"), "--key", path.join(DATA, "tls", "key.pem"),
    "--config", configFile, "--tun", "--tun-name", "qfserver0", "--tun-mtu", "1280",
    "--cc-algorithm", "bbr3", "--fec-mode", "auto", "--heartbeat-timeout-ms", "60000",
    "--admin-web", `127.0.0.1:${adminPort}`, "--admin-web-root", path.join(cores.bundle, "share", "admin-web"),
    "--admin-web-user", "admin", "--admin-web-password", password,
    "--qkey-store", path.join(DATA, "qkeys.json"), "--no-drop-privileges"], { ...process.env, CF_API_TOKEN: "" });
  try {
    console.log("等待 Caddy DNS-01 证书。内核保留启动用户权限，请在具备 NET_ADMIN 的隔离环境运行。");
    let clientReady = false;
    const clientFile = path.join(ROOT, "client.json");
    if (fs.existsSync(clientFile)) {
      const existing = JSON.parse(fs.readFileSync(clientFile, "utf8"));
      clientReady = existing.remote === `${config.domain}:${config.port}` && typeof existing.qkey === "string";
    }
    let issueFailures = 0;
    while (!stopping) {
      if (caddy.exitCode !== null || caddy.signalCode !== null) throw new Error("Caddy 已退出");
      if (server && (server.exitCode !== null || server.signalCode !== null)) throw new Error("QuicFuscate 已退出，请检查 TUN、NET_ADMIN、memlock 和日志");
      const pair = findCertificate(path.join(DATA, "certificates"), config.domain);
      if (pair) {
        const digest = crypto.createHash("sha256").update(pair.chain).update(pair.key).digest("hex");
        if (digest !== fingerprint) {
          await stop(server);
          publishCertificate(pair);
          server = startServer();
          fingerprint = digest;
          console.log("QuicFuscate 已使用 Caddy 证书启动，续期时会重启内核。");
        }
        if (!clientReady) {
          try { await issueClient(config, password, adminPort); clientReady = true; }
          catch (error) {
            if (++issueFailures >= 12) throw new Error(`无法签发客户端凭据，${error.message}`);
            console.error(`等待管理 API 就绪，${error.message}`);
          }
        }
      }
      await sleep(5000);
    }
  } finally { await Promise.all([...children].map(stop)); }
}

if (require.main === module) {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stopping = true; });
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { buildConfig, serverConfig, caddyConfig, selectAsset, findCertificate, publishCertificate, adminRequest, install };
