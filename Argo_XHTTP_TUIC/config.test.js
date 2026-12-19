"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  buildConfig, buildShoes, buildIway, buildFerron, buildLinks, selectedReleases,
  tunnelArgs, loadIdentity, certificateReady,
} = require("./index");

const argo = { CF_API_TOKEN: "dns-token", ARGO_DOMAIN: "edge.example.org", ARGO_AUTH: "tunnel-token" };
const tuic = { CF_API_TOKEN: "dns-token", CERT_DOMAIN: "direct.example.org", TUIC_PORT: "24435" };
const both = { ...tuic, ...argo };

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argo-tuic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("必填与选填分组，每个参数上一行有注释", () => {
  const src = fs.readFileSync(require.resolve("./index"), "utf8");
  for (const group of ["REQUIRED", "OPTIONAL"]) {
    const lines = src.split(`const ${group} = {`)[1].split("};")[0].split("\n");
    const keys = lines.filter(line => /^  [A-Z_]+:/.test(line));
    assert.ok(keys.length >= 5);
    for (const key of keys) assert.match(lines[lines.indexOf(key) - 1], /^  \/\/ .+/);
  }
});

test("按启用的协议选择官方 Release，不回退到 GNU 或错误架构", () => {
  const names = c => selectedReleases(c, "x64").map(r => r.name);
  assert.deepEqual(names(buildConfig(argo)), ["ferron", "shoes", "cloudflared"]);
  assert.deepEqual(names(buildConfig(tuic)), ["ferron", "iway"]);
  for (const arch of ["x64", "arm64"]) {
    for (const r of selectedReleases(buildConfig(arch === "x64" ? both : argo), arch)) {
      assert.match(r.url, /^https:\/\/github\.com\/[\w-]+\/[\w-]+\/releases\/download\//);
      assert.match(r.binary, /^[0-9a-f]{64}$/);
      if (r.name === "cloudflared") assert.match(r.url, /cloudflared-linux-(amd64|arm64)$/);
      else {
        assert.match(r.url, /-unknown-linux-musl/);
        assert.match(r.archive, /^[0-9a-f]{64}$/);
      }
    }
  }
  assert.throws(() => selectedReleases(buildConfig(tuic), "arm64"), /iway/);
});

test("缺少必填参数或输入错误时在下载前报错", () => {
  for (const [env, error] of [
    [{}, /TUIC_PORT/], [{ ...argo, ARGO_AUTH: "" }, /ARGO_AUTH/],
    [{ ...both, CF_API_TOKEN: "" }, /CF_API_TOKEN/], [{ ...tuic, CERT_DOMAIN: "" }, /CERT_DOMAIN/],
    [{ ...both, XHTTP_PORT: tuic.TUIC_PORT }, /FERRON_HTTPS_PORT/],
    [{ ...argo, ARGO_CONNECTIONS: 5 }, /ARGO_CONNECTIONS/],
    [{ ...argo, XHTTP_BUFFER_MB: "0" }, /XHTTP_BUFFER_MB/],
    [{ ...argo, XHTTP_PATH: "/test/../site" }, /XHTTP_PATH/],
    [{ ...argo, ARGO_DOMAIN: 'foo.example.com" {}' }, /ARGO_DOMAIN/],
    [{ ...argo, CFIP: "a@site.com" }, /CFIP/], [{ ...tuic, TUIC_PORT: 65536 }, /TUIC_PORT/],
    [{ ...tuic, TUIC_PASSWORD: "a\nb" }, /TUIC_PASSWORD/],
    [{ ...tuic, ACME_DIRECTORY_URL: "http://example.org" }, /ACME_DIRECTORY_URL/],
    [{ ...argo, UUID: "bad" }, /UUID/],
  ]) assert.throws(() => buildConfig(env), error);
});

test("Ferron 仅监听 TCP，按域名导出证书且不在 KDL 写入令牌", () => {
  const c = buildConfig(both);
  const kdl = buildFerron(c);
  assert.match(kdl, /default_http_port #null/);
  assert.match(kdl, /default_https_port 24435/);
  assert.match(kdl, /protocols "h1" "h2"/);
  assert.doesNotMatch(kdl, /"h3"|dns-token|tunnel-token/);
  assert.equal(kdl.match(/auto_tls_save_data/g).length, 1);
  assert.equal(kdl.match(/provider="cloudflare" api_key="\{env:CF_API_TOKEN\}"/g).length, 2);
  assert.ok(kdl.includes(c.tuic.cert) && kdl.includes(c.tuic.key));
  assert.doesNotMatch(buildFerron(buildConfig(argo)), /auto_tls_save_data/);
  assert.doesNotMatch(buildFerron(buildConfig(tuic)), /proxy /);
  const one = buildFerron(buildConfig({ ...both, ARGO_DOMAIN: tuic.CERT_DOMAIN }));
  assert.equal(one.match(/auto_tls_challenge/g).length, 1);
});

test("XHTTP 的订阅、回源路径与 Shoes 入站一致，参数覆盖默认值", () => {
  const c = buildConfig({ ...argo, XHTTP_PATH: "/a/b/", XHTTP_PORT: 8500, CFIP: "2001:db8::1",
    XHTTP_SETUP_TIMEOUT: 70, XHTTP_PACKET_TIMEOUT: 250, XHTTP_BUFFER_MB: 32 });
  const [inbound] = buildShoes(c);
  const link = new URL(buildLinks(c)[0]);
  const kdl = buildFerron(c);
  assert.equal(link.hostname, "[2001:db8::1]");
  assert.equal(link.username, inbound.protocol.protocol.user_id);
  assert.equal(link.searchParams.get("mode"), "packet-up");
  assert.equal(link.searchParams.get("path"), inbound.protocol.path);
  assert.equal(inbound.protocol.limits.setup_timeout_secs, 70);
  assert.equal(inbound.protocol.limits.packet_timeout_secs, 250);
  assert.equal(inbound.protocol.limits.max_buffered_bytes, 32 * 1024 * 1024);
  assert.ok(kdl.includes(`proxy "http://${inbound.address}"`));
  assert.match(kdl, /location "\/a\/b" remove_base=#false/);
  assert.match(kdl, /proxy_http2_only #true/);
  assert.match(tunnelArgs(c.argo).join(" "), /--protocol auto --ha-connections 4 --retries 8/);
});

test("TUIC 订阅与 TOML 使用相同凭据，支持密码特殊字符和 IPv6", () => {
  const password = 'p @#:/?%\\"';
  const c = buildConfig({ ...both, TUIC_PASSWORD: password, SERVER_IP: "[2001:db8::2]" });
  const toml = buildIway(c);
  const [link, vless] = buildLinks(c).map(raw => new URL(raw));
  assert.equal(link.protocol, "tuic:");
  assert.equal(link.hostname, "[2001:db8::2]");
  assert.equal(link.username, vless.username);
  assert.equal(decodeURIComponent(link.password), password);
  assert.equal(link.searchParams.get("congestion_control"), "bbr");
  assert.equal(link.searchParams.get("udp_relay_mode"), "quic");
  assert.ok(toml.includes(JSON.stringify(password)));
  assert.match(toml, /session_timeout = 90/);
  assert.match(toml, /auth_timeout = 20/);
  assert.match(toml, /block_private_outbound = true/);
});

test("随机凭据重启后保持不变，权限为 0600", t => {
  const file = path.join(scratch(t), "identity.json");
  const identity = loadIdentity(file);
  assert.deepEqual(loadIdentity(file), identity);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(buildLinks(buildConfig(both, identity)), buildLinks(buildConfig(both, loadIdentity(file))));
});

test("证书就绪检查涵盖域名、有效期和私钥，并用缓存的 Release 校验配置", t => {
  const dir = scratch(t);
  const c = buildConfig({ ...both, TUIC_PASSWORD: 'test\\"@#' }, undefined, dir);
  const cfg = c.tuic;
  assert.equal(certificateReady(cfg), false);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", `/CN=${cfg.domain}`, "-addext", `subjectAltName=DNS:${cfg.domain}`,
    "-keyout", cfg.key, "-out", cfg.cert], { stdio: "ignore" });
  assert.equal(certificateReady(cfg), true);
  assert.equal(certificateReady({ ...cfg, domain: argo.ARGO_DOMAIN }), false);
  assert.equal(certificateReady(cfg, Date.now() + 2 * 86400000), false);
  for (const [bin, args, body] of [
    ["iway", ["--check", "iway.toml"], buildIway(c)],
    ["shoes", ["check", "shoes.yaml"], JSON.stringify(buildShoes(c))],
    ["cloudflared", [...tunnelArgs(c.argo), "--help"]],
    ["ferron", ["--module-config"]],
  ]) {
    const file = path.join(__dirname, ".tmp", bin);
    if (!fs.existsSync(file)) continue;
    if (body) fs.writeFileSync(path.join(dir, args[1]), body);
    const out = execFileSync(file, args, { cwd: dir, encoding: "utf8", timeout: 15000 });
    if (bin === "ferron") assert.match(out, /CloudflareDnsProvider/);
  }
  fs.writeFileSync(cfg.key, "incomplete");
  assert.equal(certificateReady(cfg), false);
});
