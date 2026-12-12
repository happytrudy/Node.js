"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildConfig, buildLinks, buildCaddyfile, coreSpecs, parsePort, validUuid, getIdentity } = require("./index");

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

test("sing-box serves Hysteria2 with a persistent Cloudflare DNS-01 provider", () => {
  const settings = buildConfig(env, { filePath: "/srv/argo/.tmp" });
  const { inbounds, certificate_providers: providers } = settings.singBoxConfig;
  assert.equal(providers.length, 1);
  assert.equal(providers[0].type, "acme");
  assert.deepEqual(providers[0].domain, [env.CERT_DOMAIN]);
  assert.equal(providers[0].email, env.ACME_EMAIL);
  assert.equal(providers[0].data_directory, "/srv/argo/.tmp/certificates");
  assert.equal(providers[0].provider, "https://acme-v02.api.letsencrypt.org/directory");
  assert.deepEqual(providers[0].dns01_challenge, { provider: "cloudflare", api_token: env.CF_API_TOKEN });
  assert.equal(inbounds.length, 1);
  assert.equal(inbounds[0].type, "hysteria2");
  assert.equal(inbounds[0].listen_port, 4433);
  assert.equal(inbounds[0].users[0].password, env.HY2_PASSWORD);
  assert.equal(inbounds[0].tls.enabled, true);
  assert.equal(inbounds[0].tls.certificate_provider, providers[0].tag);
  assert.equal(inbounds[0].tls.server_name, env.CERT_DOMAIN);
  assert.ok(!JSON.stringify(settings.singBoxConfig).includes(env.ARGO_AUTH));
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
  for (const secret of [env.CF_API_TOKEN, env.ARGO_AUTH, env.HY2_PASSWORD]) {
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

test("Argo alone needs no sing-box or direct certificate domain", () => {
  const settings = buildConfig({ ...env, HY2_PORT: "0" });
  assert.equal(settings.singBoxConfig, null);
  assert.deepEqual(settings.siteDomains, [env.ARGO_DOMAIN]);
  assert.equal(settings.caddyHttpsPort, 443);
  assert.deepEqual(coreSpecs(settings).map(spec => spec.name), ["xray"]);
  assert.deepEqual(buildLinks(settings, "", "cdn.example.com", 443).map(link => new URL(link).protocol), ["vless:"]);
});

test("Hysteria2 alone needs no Xray or tunnel", () => {
  const settings = buildConfig({ ...env, ARGO_DOMAIN: "", ARGO_AUTH: "" });
  assert.equal(settings.xrayConfig, null);
  assert.deepEqual(coreSpecs(settings).map(spec => spec.name), ["sing-box"]);
  assert.doesNotMatch(buildCaddyfile(settings), /reverse_proxy/);
  assert.deepEqual(buildLinks(settings, "192.0.2.1").map(link => new URL(link).protocol), ["hysteria2:"]);
});

test("uses the correct Linux archives and check commands for both cores", () => {
  const settings = buildConfig(env);
  const [sing, xray] = coreSpecs(settings, "arm64");
  assert.match(sing.url, /linux-arm64\.tar\.gz$/);
  assert.match(xray.url, /linux-arm64-v8a\.zip$/);
  assert.deepEqual(sing.check, ["check", "-c"]);
  assert.deepEqual(xray.check, ["run", "-test", "-c"]);
  for (const spec of [sing, xray, ...coreSpecs(settings, "x64")]) assert.match(spec.sha256, /^[a-f0-9]{64}$/);
});

test("rejects invalid settings before downloading any core", () => {
  assert.throws(() => buildConfig({}), /HY2_PORT/);
  assert.throws(() => parsePort("65536", "HY2_PORT"));
  for (const invalid of [
    { CERT_DOMAIN: "*.example.com" }, { CERT_DOMAIN: "" }, { CF_API_TOKEN: "" },
    { ARGO_PROTOCOL: "http2" }, { ARGO_AUTH: "" }, { ARGO_CONNECTIONS: 0 },
    { HY2_PASSWORD: "secret\ninjection" }, { UUID: "bad" }, { ACME_DIRECTORY_URL: "http://example.com" },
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
