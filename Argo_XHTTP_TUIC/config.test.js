"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildConfig, buildLinks, buildCaddyfile, parsePort, validUuid, getIdentity } = require("./index");

const env = {
  TUIC_PORT: "4433",
  CERT_DOMAIN: "tuic.example.com",
  CF_API_TOKEN: "dummy-cloudflare-token",
  ACME_TERMS_OF_SERVICE: "https://ca.example.test/terms-v1.pdf",
  ARGO_PORT: "8001",
  ARGO_DOMAIN: "tunnel.example.com",
  ARGO_AUTH: "dummy-tunnel-token",
};

test("emits shoes XHTTP and TUIC configuration with DNS-01 cert source", () => {
  const result = buildConfig(env, {
    filePath: "/srv/argo/.tmp",
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    tuicPassword: "generated-password",
  });
  assert.equal(result.config.length, 3);
  assert.equal(result.config[0].type, "acme");
  assert.equal(result.config[0].challenge.provider, "cloudflare");
  assert.equal(result.config[0].challenge.api_token, "dummy-cloudflare-token");
  assert.equal(result.config[1].protocol.type, "tuic");
  assert.equal(result.config[1].address, "[::]:4433");
  assert.equal(result.config[1].quic_settings.certificate_source, "tuic-acme");
  assert.equal(result.config[1].quic_settings.congestion_control.controller, "bbr");
  assert.equal(result.config[1].quic_settings.pmtu, false);
  assert.equal(result.config[1].protocol.gc_lifetime, 30);
  assert.equal(result.config[2].protocol.type, "xhttp");
  assert.equal(result.config[2].protocol.protocol.type, "vless");
  assert.equal(result.config[2].protocol.path, "/550e8400-e29b-41d4-a716-446655440000-xhttp");
  assert.equal(result.config[2].address, "127.0.0.1:8001");
  assert.ok(JSON.stringify(result.config).includes("dummy-cloudflare-token"));
  assert.equal(result.config[0].state_dir, "/srv/argo/.tmp/certificates");
});

test("uses an explicit XHTTP path when provided", () => {
  const result = buildConfig({ ARGO_DOMAIN: "tunnel.example.com", ARGO_AUTH: "token", CF_API_TOKEN: "dns-token", XHTTP_PATH: "/custom" }, {
    uuid: "550e8400-e29b-41d4-a716-446655440000",
  });
  assert.equal(result.config[0].protocol.path, "/custom");
});

test("serves one HTTPS site and routes the configured XHTTP path to shoes", () => {
  const settings = buildConfig({
    ...env, XHTTP_PATH: "/edge", CADDY_HTTPS_PORT: "9443", SITE_ROOT: "./web",
  }, { uuid: "550e8400-e29b-41d4-a716-446655440000", tuicPassword: "password" });
  const caddyfile = buildCaddyfile(settings);
  assert.match(caddyfile, /@xhttp path "\/edge" "\/edge\/\*"/);
  assert.match(caddyfile, /reverse_proxy 127\.0\.0\.1:8001/);
  assert.match(caddyfile, /https:\/\/tuic\.example\.com:9443, https:\/\/tunnel\.example\.com:9443/);
  assert.match(caddyfile, /acme_dns cloudflare \{env\.CADDY_CF_API_TOKEN\}/);
  assert.equal((caddyfile.match(/file_server/g) || []).length, 1);
  assert.match(caddyfile, /protocols h1 h2\n/);
  assert.equal(settings.siteRoot, require("node:path").join(__dirname, "web"));
});

test("allows Caddy TCP and TUIC UDP to share the configured port number", () => {
  const settings = buildConfig({ ...env, TUIC_PORT: "443", CADDY_HTTPS_PORT: "443" });
  assert.equal(settings.caddyHttpsPort, settings.tuicPort);
  assert.equal(buildConfig(env).caddyHttpsPort, 4433);
});

test("keeps the Caddy HTTPS listener separate from Shoes XHTTP and supports the XHTTP_PORT name", () => {
  assert.throws(() => buildConfig({ ...env, XHTTP_PORT: "9443", CADDY_HTTPS_PORT: "9443" }), /Caddy HTTPS listener and XHTTP_PORT/);
  const settings = buildConfig({ ...env, XHTTP_PORT: "8002" });
  assert.equal(settings.argoPort, 8002);
  assert.match(buildCaddyfile(settings), /reverse_proxy 127\.0\.0\.1:8002/);
});

test("TUIC-only site has no XHTTP route and Argo-only site uses the Argo domain", () => {
  const tuic = buildConfig({ ...env, ARGO_DOMAIN: "", ARGO_AUTH: "" });
  assert.doesNotMatch(buildCaddyfile(tuic), /reverse_proxy/);
  const argo = buildConfig({ ARGO_DOMAIN: "tunnel.example.com", ARGO_AUTH: "token", CF_API_TOKEN: "dns-token" });
  assert.match(buildCaddyfile(argo), /https:\/\/tunnel\.example\.com:443/);
});

test("accepts Cloudflare and TUIC hostnames on the same website", () => {
  const settings = buildConfig(env);
  assert.deepEqual(settings.siteDomains, ["tuic.example.com", "tunnel.example.com"]);
  assert.match(buildCaddyfile(settings), /https:\/\/tuic\.example\.com:4433, https:\/\/tunnel\.example\.com:4433/);
});

test("rejects TCP port collisions and unsafe path delimiters", () => {
  assert.throws(() => buildConfig({ ...env, CADDY_HTTPS_PORT: "8001" }), /Caddy HTTPS listener/);
  for (const XHTTP_PATH of ["/edge*", "/edge{", '/edge"', "/edge\\", "/edge\npath"]) {
    assert.throws(() => buildConfig({ ...env, XHTTP_PATH }));
  }
});

test("supports Argo-only operation without creating ACME or TUIC entries", () => {
  const result = buildConfig({ ARGO_DOMAIN: "tunnel.example.com", ARGO_AUTH: "token", CF_API_TOKEN: "dns-token" }, {
    filePath: "/tmp/argo", uuid: "550e8400-e29b-41d4-a716-446655440000",
  });
  assert.equal(result.config.length, 1);
  assert.equal(result.config[0].protocol.type, "xhttp");
});

test("supports TUIC-only operation without an Argo origin", () => {
  const result = buildConfig({ ...env, ARGO_DOMAIN: "", ARGO_AUTH: "" }, {
    uuid: "550e8400-e29b-41d4-a716-446655440000", tuicPassword: "password",
  });
  assert.equal(result.config.length, 2);
  assert.equal(result.enableArgo, false);
});

test("rejects invalid ports, domains, and invalid tunnel protocol", () => {
  assert.throws(() => parsePort("65536", "TUIC_PORT"));
  assert.throws(() => buildConfig({ ...env, CERT_DOMAIN: "*.example.com" }));
  assert.doesNotThrow(() => buildConfig({ ...env, ACME_TERMS_OF_SERVICE: "" }));
  assert.throws(() => buildConfig({ ...env, ARGO_PROTOCOL: "http2" }));
});

test("UUID validation rejects invalid values", () => {
  assert.equal(validUuid("550e8400-e29b-41d4-a716-446655440000"), true);
  assert.equal(validUuid("bad"), false);
});

test("identity is stable for the same machine hostname seed", () => {
  const first = getIdentity("container-host-123");
  const second = getIdentity("container-host-123");
  const other = getIdentity("another-container");
  assert.deepEqual(first, second);
  assert.notEqual(first.uuid, other.uuid);
  assert.notEqual(first.password, other.password);
  assert.equal(validUuid(first.uuid), true);
});

test("builds subscription links without a management listener", () => {
  const settings = buildConfig(env, {
    uuid: "550e8400-e29b-41d4-a716-446655440000", tuicPassword: "password",
  });
  const links = buildLinks(settings, "2001:db8::1", "cdn.example.com", 443);
  assert.equal(links.length, 2);
  const tuic = new URL(links[0]);
  assert.equal(tuic.hostname, "[2001:db8::1]");
  assert.equal(tuic.port, "4433");
  assert.equal(tuic.searchParams.get("sni"), "tuic.example.com");
  const xhttp = new URL(links[1]);
  assert.equal(xhttp.searchParams.get("path"), settings.xhttpPath);
  assert.equal(xhttp.searchParams.get("host"), "tunnel.example.com");
});
