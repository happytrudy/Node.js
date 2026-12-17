"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const net = require("node:net");
const { buildConfig, serverConfig, caddyConfig, selectAsset, findCertificate, adminRequest } = require("./index");

const config = buildConfig({ CERT_DOMAIN: "vpn.example.com", QUIC_PORT: "443", CF_API_TOKEN: "test-token" });

test("requires a hostname, a UDP port and DNS credentials", () => {
  for (const domain of ["", "*.example.com", "example.com\n{}", "-bad.example.com"]) {
    assert.throws(() => buildConfig({ CERT_DOMAIN: domain, QUIC_PORT: "443", CF_API_TOKEN: "token" }));
  }
  for (const port of ["", "0", "65536", "443.5", "443 --help"]) {
    assert.throws(() => buildConfig({ CERT_DOMAIN: "vpn.example.com", QUIC_PORT: port, CF_API_TOKEN: "token" }));
  }
  assert.throws(() => buildConfig({ CERT_DOMAIN: "vpn.example.com", QUIC_PORT: "443" }));
});

test("Caddy automates DNS certificates without taking the UDP listener", () => {
  const caddy = caddyConfig(config);
  assert.deepEqual(caddy.apps.http.servers.web.protocols, ["h1", "h2"]);
  assert.deepEqual(caddy.apps.http.servers.web.listen, [":443"]);
  assert.equal(caddy.apps.tls.automation.policies[0].issuers[0].challenges.dns.provider.name, "cloudflare");
  assert.ok(!JSON.stringify(caddy).includes("test-token"));
});

test("selects the correct official server bundle and requires a digest", () => {
  const asset = name => ({ name, digest: "sha256:" + "a".repeat(64), browser_download_url: `https://github.com/Christopher-Schulze/QuicFuscate/releases/download/v0.6.1/${name}` });
  const assets = [asset("quicfuscate-server-bundle-0.6.1-time.tar.gz"), asset("quicfuscate-server-bundle-linux-arm64-0.6.1-time.tar.gz")];
  assert.equal(selectAsset(assets, "x64"), assets[0]);
  assert.equal(selectAsset(assets, "arm64"), assets[1]);
  assert.throws(() => selectAsset([{ ...assets[0], digest: null }], "x64"));
  assert.throws(() => selectAsset([{ ...assets[0], browser_download_url: "https://example.com/file" }], "x64"));
});

test("lossy-path defaults enable adaptive recovery and pacing", () => {
  const toml = serverConfig(config);
  for (const value of ['cc_algorithm = "bbr3"', 'mode = "auto"', 'mode = "dynamic"', 'dynamic_wire_image = "performance"', "stream_every = 3", "tun_mtu = 1280", "max_udp_payload = 1232", "enable_pacing = true"]) assert.ok(toml.includes(value));
});

test("checks certificate hostname, lifetime and private key", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "qf-cert-test-"));
  try {
    const key = path.join(temporary, "vpn.example.com.key");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=vpn.example.com", "-addext", "subjectAltName=DNS:vpn.example.com", "-keyout", key, "-out", path.join(temporary, "vpn.example.com.crt")], { stdio: "ignore" });
    assert.ok(findCertificate(temporary, "vpn.example.com"));
    assert.equal(findCertificate(temporary, "other.example.com"), null);
    assert.equal(findCertificate(temporary, "vpn.example.com", Date.now() + 86400000 * 2), null);
    fs.writeFileSync(key, "invalid key");
    assert.equal(findCertificate(temporary, "vpn.example.com"), null);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test("official release accepts generated TOML", { skip: !process.env.QF_TEST_BIN }, () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "qf-config-test-"));
  try {
    const file = path.join(temporary, "server.toml");
    fs.writeFileSync(file, serverConfig(config));
    execFileSync(process.env.QF_TEST_BIN, ["client", "--remote", "127.0.0.1:443", "--config", file, "--list-fingerprints"], { stdio: "pipe", timeout: 30000 });
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test("official Caddy accepts generated JSON", { skip: !process.env.CADDY_TEST_BIN }, () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "qf-caddy-test-"));
  try {
    const file = path.join(temporary, "caddy.json");
    fs.writeFileSync(file, JSON.stringify(caddyConfig(config)));
    execFileSync(process.env.CADDY_TEST_BIN, ["validate", "--config", file], { env: { ...process.env, CF_API_TOKEN: "a".repeat(40) }, stdio: "pipe", timeout: 30000 });
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test("official server signs a QKey through authenticated local API", { skip: !process.env.QF_TEST_BIN, timeout: 30000 }, async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "qf-api-test-"));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  let child;
  let output = "";
  try {
    const key = path.join(temporary, "key.pem");
    const cert = path.join(temporary, "cert.pem");
    const toml = path.join(temporary, "server.toml");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=vpn.example.com", "-keyout", key, "-out", cert], { stdio: "ignore" });
    fs.writeFileSync(toml, serverConfig(config) + "\n[security]\nlock_memory = false\nlock_blocks = false\n");
    child = spawn(process.env.QF_TEST_BIN, ["server", "--listen", "127.0.0.1:0", "--cert", cert, "--key", key, "--config", toml,
      "--admin-web", `127.0.0.1:${port}`, "--admin-web-user", "admin", "--admin-web-password", "integration-test-password-very-long",
      "--qkey-store", path.join(temporary, "qkeys.json"), "--no-drop-privileges"], { cwd: temporary });
    child.stderr.on("data", chunk => output += chunk);
    child.stdout.on("data", chunk => output += chunk);
    const exited = new Promise(resolve => child.once("exit", resolve));
    let login;
    for (let attempt = 0; attempt < 40; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(output);
      try { login = await adminRequest(port, "/api/login", { username: "admin", password: "integration-test-password-very-long" }); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
    assert.ok(login, output);
    assert.ok(login.cookie);
    assert.ok(login.csrf);
    const issued = await adminRequest(port, "/api/qkey", { name: "test", port: 443, stealth: "dynamic", fec: "auto" }, login);
    assert.match(issued.data.data.qkey, /^QKey-/);
    child.kill("SIGTERM");
    await exited;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
