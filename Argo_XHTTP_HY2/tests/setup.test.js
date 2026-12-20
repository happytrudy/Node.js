"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { settings, serviceFile } = require("../index");

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "argo setup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(__dirname, "../index.js"), path.join(root, "index.js"));
  return root;
}

function run(root, ...args) {
  return spawnSync(process.execPath, [path.join(root, "index.js"), ...args], {
    env: { PATH: process.env.PATH, ARGO_AUTH: "private-tunnel", SECRET_OTHER: "omit" },
    encoding: "utf8",
    timeout: 10000,
  });
}

test("仅使用项目配置和旧版兼容参数", () => {
  const c = settings({ CF_API_TOKEN: " token ", ARGO_PORT: "8009", CADDY_HTTPS_PORT: "443", SECRET_OTHER: "no" });
  assert.equal(c.CF_API_TOKEN, "token");
  assert.equal(c.FERRON_HTTPS_PORT, "443");
  assert.equal(c.XHTTP_PORT, "8009");
  assert.equal(c.SECRET_OTHER, undefined);
  assert.equal(settings({ ARGO_PORT: "8009", XHTTP_PORT: "8100" }).XHTTP_PORT, "8100");
});

test("systemd 文件使用安装目录，拒绝注入新指令", () => {
  const unit = serviceFile("/opt/Example 100%");
  assert.match(unit, /ExecStart="\/opt\/Example 100%%\/launcher" --run-only/);
  assert.doesNotMatch(unit, /node|EnvironmentFile|--setup-test/);
  assert.throws(() => serviceFile("/opt/example\nExecStart=bad"));
});

test("安装成功后才生成服务文件，凭据通过 stdin 传递", t => {
  const root = sandbox(t);
  const file = path.join(root, "launcher");
  fs.writeFileSync(file, [
    "#!" + process.execPath,
    'const config = JSON.parse(require("fs").readFileSync(0, "utf8"));',
    'if (process.argv.slice(2).join(" ") !== "--setup-test --offline" ||',
    '    config.ARGO_AUTH !== "private-tunnel" || process.env.ARGO_AUTH || config.SECRET_OTHER) process.exit(3);',
  ].join("\n"), { mode: 0o755 });
  const result = run(root, "--offline");
  assert.equal(result.status, 0, result.stderr);
  const unit = fs.readFileSync(path.join(root, "argo.service"), "utf8");
  assert.equal(fs.readFileSync(path.join(root, "argo.services"), "utf8"), unit);
  assert.equal(unit, serviceFile(root));
  assert.doesNotMatch(unit + result.stdout + result.stderr, /private-tunnel/);
  fs.writeFileSync(file, "#!/bin/sh\nexit 2\n");
  assert.notEqual(run(root).status, 0);
  assert.equal(fs.readFileSync(path.join(root, "argo.service"), "utf8"), unit);
});

test("首次安装失败时没有服务文件", t => {
  const root = sandbox(t);
  fs.writeFileSync(path.join(root, "launcher"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.notEqual(run(root).status, 0);
  assert.equal(fs.existsSync(path.join(root, "argo.services")), false);
  assert.equal(fs.existsSync(path.join(root, "argo.service")), false);
});

test("从源码目录解压本机架构的启动器并校验摘要", t => {
  const root = sandbox(t);
  const cpu = { x64: "amd64", arm64: "arm64" }[process.arch];
  const file = "launcher-linux-" + cpu + ".gz";
  fs.mkdirSync(path.join(root, "prebuilt"));
  for (const name of [file, file + ".sha256"]) {
    fs.copyFileSync(path.join(__dirname, "../prebuilt", name), path.join(root, "prebuilt", name));
  }
  const result = run(root, "--offline");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.tmp\/xy/);
  assert.equal(fs.existsSync(path.join(root, "launcher")), true);
  fs.writeFileSync(path.join(root, "prebuilt", file + ".sha256"), "invalid");
  assert.match(run(root).stderr, /SHA-256/);
});
