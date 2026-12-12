"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { buildConfig, buildLinks, buildCaddyfile, xrayRelease, syncCertificate, parsePort, validUuid, getIdentity } = require("./index");

const env = {
  HY2_PORT: "4433",
  HY2_PASSWORD: "password:@/%",
  CERT_DOMAIN: "hy2.example.com",
  CF_API_TOKEN: "dummy-cloudflare-token",
  ACME_EMAIL: "admin@example.com",
  ARGO_DOMAIN: "tunnel.example.com",
  ARGO_AUTH: "dummy-tunnel-token",
  UUID: "550e8400-e29b-41d4-a716-446655440000",
};

test("one Xray config serves VLESS and Hysteria2 with Caddy-managed TLS", () => {
  const settings = buildConfig(env, { filePath: "/srv/argo/.tmp" });
  const { inbounds } = settings.xrayConfig;
  assert.deepEqual(inbounds.map(i => i.protocol), ["vless", "hysteria"]);
  const hy2 = inbounds[1];
  assert.equal(hy2.port, 4433);
  assert.deepEqual(hy2.settings, { version: 2, users: [{ auth: env.HY2_PASSWORD }] });
  assert.equal(hy2.streamSettings.network, "hysteria");
  assert.equal(hy2.streamSettings.hysteriaSettings.version, 2);
  assert.equal(hy2.streamSettings.security, "tls");
  assert.deepEqual(hy2.streamSettings.tlsSettings.alpn, ["h3"]);
  assert.deepEqual(hy2.streamSettings.tlsSettings.certificates, [{
    certificateFile: "/srv/argo/.tmp/hy2-tls/fullchain.pem",
    keyFile: "/srv/argo/.tmp/hy2-tls/privkey.pem",
    oneTimeLoading: false,
  }]);
  assert.match(buildCaddyfile(settings), /acme_ca "https:\/\/acme-v02\.api\.letsencrypt\.org\/directory"/);
  assert.match(buildCaddyfile(settings), /email "admin@example.com"/);
});

test("publishes only valid Caddy pairs and keeps the current pair during renewal", t => {
  const filePath = fs.mkdtempSync(path.join(os.tmpdir(), "hy2-cert-"));
  t.after(() => fs.rmSync(filePath, { recursive: true, force: true }));
  const settings = buildConfig(env, { filePath });
  const dir = path.join(settings.certDir, "certificates", "test-issuer", env.CERT_DOMAIN);
  fs.mkdirSync(dir, { recursive: true });
  const crt = path.join(dir, `${env.CERT_DOMAIN}.crt`);
  const key = path.join(dir, `${env.CERT_DOMAIN}.key`);
  const live = path.join(settings.tlsDir, "fullchain.pem");
  function issue(domain, days) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", String(days), "-subj", `/CN=${domain}`, "-addext", `subjectAltName=DNS:${domain}`,
      "-keyout", key, "-out", crt], { stdio: "ignore" });
  }
  assert.equal(syncCertificate(settings), false);
  issue(env.ARGO_DOMAIN, 1);
  assert.equal(syncCertificate(settings), false);
  issue(env.CERT_DOMAIN, 1);
  const firstKey = fs.readFileSync(key);
  assert.equal(syncCertificate(settings), true);
  const first = fs.readFileSync(live);
  const link = fs.readlinkSync(settings.tlsDir);
  assert.equal(syncCertificate(settings), true);
  assert.equal(fs.readlinkSync(settings.tlsDir), link);
  issue(env.CERT_DOMAIN, 2);
  const secondKey = fs.readFileSync(key);
  fs.writeFileSync(key, firstKey);
  assert.equal(syncCertificate(settings), false);
  assert.deepEqual(fs.readFileSync(live), first);
  fs.writeFileSync(key, secondKey);
  assert.equal(syncCertificate(settings), true);
  assert.notEqual(fs.readlinkSync(settings.tlsDir), link);
  assert.deepEqual(fs.readFileSync(live), fs.readFileSync(crt));
  const liveKey = path.join(settings.tlsDir, "privkey.pem");
  assert.deepEqual(fs.readFileSync(liveKey), secondKey);
  assert.equal(fs.statSync(liveKey).mode & 0o777, 0o600);
  fs.writeFileSync(crt, "incomplete");
  assert.equal(syncCertificate(settings), false);
  assert.deepEqual(fs.readFileSync(liveKey), secondKey);
});

test("Xray binds VLESS over XHTTP to loopback with the subscription UUID and path", () => {
  const settings = buildConfig(env);
  const [inbound] = settings.xrayConfig.inbounds;
  assert.equal(inbound.listen, "127.0.0.1");
  assert.equal(inbound.port, 8001);
  assert.equal(inbound.protocol, "vless");
  assert.deepEqual(inbound.settings, { clients: [{ id: env.UUID }], decryption: "none" });
  assert.equal(inbound.streamSettings.network, "xhttp");
  assert.deepEqual(inbound.streamSettings.xhttpSettings, { path: `/${env.UUID}-xhttp`, mode: "auto" });
  assert.ok(!JSON.stringify(inbound).includes(env.HY2_PASSWORD));
  for (const secret of [env.CF_API_TOKEN, env.ARGO_AUTH]) {
    assert.ok(!JSON.stringify(settings.xrayConfig).includes(secret));
  }
});

test("Caddy serves both domains and routes only the XHTTP path to Xray", () => {
  const settings = buildConfig({
    ...env, XHTTP_PATH: "/edge", XHTTP_PORT: "8002", CADDY_HTTPS_PORT: "9443", SITE_ROOT: "./web",
  });
  const caddyfile = buildCaddyfile(settings);
  assert.equal(settings.xrayConfig.inbounds[0].streamSettings.xhttpSettings.path, "/edge");
  assert.equal(settings.xrayConfig.inbounds[0].port, 8002);
  assert.match(caddyfile, /@xhttp path "\/edge" "\/edge\/\*"/);
  assert.match(caddyfile, /reverse_proxy 127\.0\.0\.1:8002/);
  assert.match(caddyfile, /https:\/\/hy2\.example\.com:9443, https:\/\/tunnel\.example\.com:9443/);
  assert.match(caddyfile, /acme_dns cloudflare \{env\.CADDY_CF_API_TOKEN\}/);
  assert.ok(caddyfile.includes(JSON.stringify(settings.certDir)));
  assert.ok(!caddyfile.includes(env.CF_API_TOKEN));
  assert.equal((caddyfile.match(/file_server/g) || []).length, 1);
  assert.match(caddyfile, /protocols h1 h2\n/);
  assert.equal(settings.siteRoot, path.join(__dirname, "web"));
});

test("Caddy TCP can share the Hysteria2 UDP port but not the Xray TCP port", () => {
  assert.equal(buildConfig(env).caddyHttpsPort, 4433);
  assert.equal(buildConfig({ ...env, HY2_PORT: "443", CADDY_HTTPS_PORT: "443" }).caddyHttpsPort, 443);
  assert.throws(() => buildConfig({ ...env, CADDY_HTTPS_PORT: "8001" }), /Caddy HTTPS listener/);
});

test("Argo alone needs no direct certificate domain or HY2 credentials", () => {
  const settings = buildConfig({ ...env, HY2_PORT: "0" });
  assert.deepEqual(settings.xrayConfig.inbounds.map(i => i.protocol), ["vless"]);
  assert.ok(!JSON.stringify(settings.xrayConfig).includes(env.HY2_PASSWORD));
  assert.deepEqual(settings.siteDomains, [env.ARGO_DOMAIN]);
  assert.equal(settings.caddyHttpsPort, 443);
  assert.deepEqual(buildLinks(settings, "", "cdn.example.com", 443).map(link => new URL(link).protocol), ["vless:"]);
});

test("Hysteria2 alone uses Xray without a tunnel", () => {
  const settings = buildConfig({ ...env, ARGO_DOMAIN: "", ARGO_AUTH: "" });
  assert.deepEqual(settings.xrayConfig.inbounds.map(i => i.protocol), ["hysteria"]);
  assert.doesNotMatch(buildCaddyfile(settings), /reverse_proxy/);
  assert.deepEqual(buildLinks(settings, "192.0.2.1").map(link => new URL(link).protocol), ["hysteria2:"]);
});

test("selects the official latest Xray asset and its release digest for each architecture", () => {
  const release = {
    tag_name: "v99.1.2",
    assets: ["Xray-linux-64.zip", "Xray-linux-arm64-v8a.zip"].map((name, i) => ({
      name, digest: `sha256:${String(i).repeat(64)}`,
      browser_download_url: `https://github.com/XTLS/Xray-core/releases/download/v99.1.2/${name}`,
    })),
  };
  for (const [i, arch] of ["x64", "arm64"].entries()) {
    assert.deepEqual(xrayRelease(release, arch), {
      version: "99.1.2", url: release.assets[i].browser_download_url, sha256: String(i).repeat(64),
    });
  }
  assert.throws(() => xrayRelease({ ...release, prerelease: true }));
  assert.throws(() => xrayRelease({ ...release, assets: [] }));
  release.assets[0].digest = null;
  assert.throws(() => xrayRelease(release, "x64"), /SHA-256/);
  release.assets[1].browser_download_url = "https://example.org/Xray-linux-arm64-v8a.zip";
  assert.throws(() => xrayRelease(release, "arm64"), /下载地址/);
});

test("rejects invalid settings before downloading any core", () => {
  assert.throws(() => buildConfig({}), /HY2_PORT/);
  assert.throws(() => parsePort("65536", "HY2_PORT"));
  for (const invalid of [
    { CERT_DOMAIN: "*.example.com" }, { CERT_DOMAIN: "" }, { CF_API_TOKEN: "" },
    { ARGO_PROTOCOL: "http2" }, { ARGO_AUTH: "" }, { ARGO_CONNECTIONS: 0 },
    { HY2_PASSWORD: "secret\ninjection" }, { UUID: "bad" }, { ACME_DIRECTORY_URL: "http://example.com" },
    { ACME_EMAIL: "test@example.com\nadmin off" },
  ]) assert.throws(() => buildConfig({ ...env, ...invalid }));
  for (const XHTTP_PATH of ["/edge*", "/edge{", '/edge"', "/edge\\", "/edge\npath"]) {
    assert.throws(() => buildConfig({ ...env, XHTTP_PATH }));
  }
});

test("identity is stable for the same machine hostname seed", () => {
  const first = getIdentity("container-host-123");
  const other = getIdentity("another-container");
  assert.deepEqual(first, getIdentity("container-host-123"));
  assert.notEqual(first.uuid, other.uuid);
  assert.notEqual(first.password, other.password);
  assert.equal(validUuid(first.uuid), true);
  assert.equal(validUuid("bad"), false);
});

test("subscription encodes Hysteria2 passwords, IPv6 and the Xray path", () => {
  const settings = buildConfig(env);
  const [hy2, xhttp] = buildLinks(settings, "2001:db8::1", "cdn.example.com", 443).map(link => new URL(link));
  assert.equal(hy2.protocol, "hysteria2:");
  assert.equal(decodeURIComponent(hy2.username), env.HY2_PASSWORD);
  assert.equal(hy2.hostname, "[2001:db8::1]");
  assert.equal(hy2.port, "4433");
  assert.equal(hy2.searchParams.get("sni"), env.CERT_DOMAIN);
  assert.equal(hy2.searchParams.get("insecure"), "0");
  assert.equal(xhttp.protocol, "vless:");
  assert.equal(xhttp.username, env.UUID);
  assert.equal(xhttp.searchParams.get("type"), "xhttp");
  assert.equal(xhttp.searchParams.get("path"), settings.xhttpPath);
  assert.equal(xhttp.searchParams.get("host"), env.ARGO_DOMAIN);
});
