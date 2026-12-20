"use strict";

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
  FERRON_HTTP_PORT: "8080", // Argo 的 HTTP 回源，仅监听 127.0.0.1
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

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { gunzipSync } = require("node:zlib");
const { spawn } = require("node:child_process");

const ROOT = __dirname;
const launcher = path.join(ROOT, "launcher");

function settings(env) {
  const values = { ...REQUIRED, ...OPTIONAL };
  for (const key of Object.keys(values)) {
    values[key] = String(env[key] ?? values[key]).trim();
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

// 源码目录包含两种架构的压缩启动器。单架构部署包已经包含 launcher。
function prepareLauncher() {
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
  if (process.platform !== "linux" || !arch) throw Error("仅支持 Linux amd64 和 arm64");
  const bin = path.join(ROOT, "prebuilt", "launcher-linux-" + arch + ".gz");
  if (!fs.existsSync(bin)) {
    if (!fs.existsSync(launcher)) throw Error("缺少 launcher，请使用完整的项目目录或部署包");
    fs.accessSync(launcher, fs.constants.X_OK);
    return;
  }
  const expected = fs.readFileSync(bin + ".sha256", "utf8").trim();
  const bytes = gunzipSync(fs.readFileSync(bin), { maxOutputLength: 16 << 20 });
  const digest = data => crypto.createHash("sha256").update(data).digest("hex");
  if (digest(bytes) !== expected) throw Error("Rust launcher SHA-256 校验失败");
  if (fs.existsSync(launcher) && fs.lstatSync(launcher).isFile() &&
      fs.statSync(launcher).size === bytes.length && digest(fs.readFileSync(launcher)) === expected) {
    fs.accessSync(launcher, fs.constants.X_OK);
    return;
  }
  publish(launcher, bytes, 0o755);
}

function serviceFile(root) {
  if (/[\x00-\x1f\x7f"\\$]/.test(root) || root.trimEnd() !== root)
    throw Error("请使用不含控制符、双引号、反斜杠、美元符号和尾随空格的目录");
  const dir = root.replaceAll("%", "%%");
  const quote = name => name.includes(" ") ? '"' + name + '"' : name;
  return [
    "[Unit]",
    "Description=Argo XHTTP and Hysteria2",
    "Wants=network-online.target",
    "After=network-online.target",
    "StartLimitIntervalSec=120",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=exec",
    "User=" + process.getuid(),
    "Group=" + process.getgid(),
    "WorkingDirectory=" + dir,
    "ExecStart=" + quote(dir + "/launcher") + " --run-only",
    "Restart=on-failure",
    "RestartSec=10s",
    "KillMode=mixed",
    "TimeoutStopSec=45s",
    "LimitNOFILE=65536",
    "LimitCORE=0",
    "UMask=0077",
    "CapabilityBoundingSet=CAP_NET_BIND_SERVICE",
    "AmbientCapabilities=CAP_NET_BIND_SERVICE",
    "NoNewPrivileges=yes",
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    "ReadWritePaths=" + quote(dir + "/.tmp"),
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

async function main(args) {
  if (args.length > 1 || (args.length && args[0] !== "--offline"))
    throw Error("用法 node index.js [--offline]");
  const config = settings(process.env);
  const unit = serviceFile(ROOT);
  prepareLauncher();
  // 只通过标准输入传递配置，避免把令牌放入命令行或 systemd 文件。
  const env = { ...process.env };
  for (const key of Object.keys(config)) delete env[key];
  const child = spawn(launcher, ["--setup-test", ...args], {
    cwd: ROOT, env, stdio: ["pipe", "inherit", "inherit"],
  });
  let interrupted = false;
  function stop() {
    interrupted = true;
    child.kill("SIGTERM");
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.stdin.on("error", err => { if (err.code !== "EPIPE") reject(err); });
      child.on("close", (code, signal) => {
        if (interrupted || code !== 0) reject(Error("安装或试运行未完成 " + (signal || code)));
        else resolve();
      });
      child.stdin.end(JSON.stringify(config));
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  for (const name of ["argo.services", "argo.service"]) publish(path.join(ROOT, name), unit, 0o644);
  console.log("试运行已结束，已生成 argo.services 和 argo.service。请在项目目录用 root 执行以下命令");
  console.log("install -m 0644 argo.service /etc/systemd/system/argo.service");
  console.log("systemctl daemon-reload");
  console.log("systemctl enable --now argo.service");
}

if (require.main === module) main(process.argv.slice(2)).catch(err => {
  console.error("[安装失败]", err.message);
  process.exitCode = 1;
});

module.exports = { settings, serviceFile };
