"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { buildConfig, buildLinks, buildCaddyfile, buildHy2Client, singBoxRelease, refreshCertificate, xrayRelease, syncCertificate, parsePort, validUuid, getIdentity } = require("./index");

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

test("only sing-box serves HY2 with Caddy TLS and the shared site", () => {
  const settings = buildConfig(env, { filePath: "/srv/argo/.tmp" });
  assert.deepEqual(settings.xrayConfig.inbounds.map(i => i.protocol), ["vless"]);
  const [hy2] = settings.singBoxConfig.inbounds;
  assert.equal(hy2.type, "hysteria2");
  assert.equal(hy2.listen_port, 4433);
  assert.deepEqual(hy2.users, [{ password: env.HY2_PASSWORD }]);
  assert.equal(hy2.ignore_client_bandwidth, false);
  assert.deepEqual(hy2.masquerade, { type: "file", directory: settings.siteRoot });
  assert.deepEqual(hy2.tls, {
    enabled: true, alpn: ["h3"],
    certificate_path: "/srv/argo/.tmp/hy2-tls/fullchain.pem",
    key_path: "/srv/argo/.tmp/hy2-tls/privkey.pem",
  });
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
  const events = [];
  const service = {};
  const refresh = () => refreshCertificate(settings, service, () => events.push("check"), () => {
    events.push("start");
    service.child = { kill: signal => events.push(signal) };
  });
  assert.equal(refresh(), false);
  issue(env.ARGO_DOMAIN, 1);
  assert.equal(syncCertificate(settings), false);
  issue(env.CERT_DOMAIN, 1);
  const firstKey = fs.readFileSync(key);
  assert.equal(syncCertificate(settings), true);
  assert.ok(refresh());
  assert.ok(refresh());
  assert.deepEqual(events, ["check", "start"]);
  const first = fs.readFileSync(live);
  const link = fs.readlinkSync(settings.tlsDir);
  assert.equal(syncCertificate(settings), true);
  assert.equal(fs.readlinkSync(settings.tlsDir), link);
  issue(env.CERT_DOMAIN, 2);
  const secondKey = fs.readFileSync(key);
  fs.writeFileSync(key, firstKey);
  assert.equal(syncCertificate(settings), false);
  assert.deepEqual(fs.readFileSync(live), first);
  assert.equal(refresh(), false);
  fs.writeFileSync(key, secondKey);
  assert.throws(() => refreshCertificate(settings, service, () => { throw Error("check failed"); }), /check failed/);
  assert.deepEqual(events, ["check", "start"]);
  assert.ok(refresh());
  assert.ok(refresh());
  assert.deepEqual(events, ["check", "start", "check", "SIGHUP"]);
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
  assert.equal(settings.singBoxConfig, null);
  assert.deepEqual(settings.siteDomains, [env.ARGO_DOMAIN]);
  assert.equal(settings.caddyHttpsPort, 443);
  assert.deepEqual(buildLinks(settings, "", "cdn.example.com", 443).map(link => new URL(link).protocol), ["vless:"]);
});

test("Hysteria2 alone uses sing-box without a tunnel", () => {
  const settings = buildConfig({ ...env, ARGO_DOMAIN: "", ARGO_AUTH: "" });
  assert.deepEqual(settings.xrayConfig.inbounds, []);
  assert.equal(settings.singBoxConfig.inbounds.length, 1);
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
      version: "99.1.2", member: "xray", url: release.assets[i].browser_download_url, sha256: String(i).repeat(64),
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

test("client requests Chrome QUIC and Brutal with configurable rates", () => {
  const settings = buildConfig({ ...env, HY2_UP_MBPS: "12", HY2_DOWN_MBPS: "89" });
  const [client] = buildHy2Client(settings, "[2001:db8::1]").outbounds;
  assert.deepEqual(client, {
    type: "hysteria2", tag: "hy2-out", server: "2001:db8::1", server_port: 4433,
    password: env.HY2_PASSWORD, up_mbps: 12, down_mbps: 89, disable_chrome_parrot: false,
    tls: { enabled: true, server_name: env.CERT_DOMAIN, alpn: ["h3"] },
  });
  assert.deepEqual(buildConfig(env).hy2Bandwidth, { up_mbps: 1000, down_mbps: 1000 });
  for (const raw of ["0", "-1", "2.5", "NaN", "4294967296"]) {
    assert.throws(() => buildConfig({ ...env, HY2_UP_MBPS: raw }), /HY2_UP_MBPS/);
  }
});

test("sing-box selects the correct release member and digest", () => {
  for (const arch of ["x64", "arm64"]) {
    const folder = "sing-box-1.14.9-linux-" + (arch === "x64" ? "amd64" : arch) + "-musl";
    const name = folder + ".tar.gz";
    const url = "https://github.com/SagerNet/sing-box/releases/download/v1.14.9/" + name;
    const sha256 = "a".repeat(64);
    const release = { tag_name: "v1.14.9", assets: [{ name, browser_download_url: url, digest: "sha256:" + sha256 }] };
    assert.deepEqual(singBoxRelease(release, arch), { version: "1.14.9", member: folder + "/sing-box", url, sha256 });
    assert.throws(() => singBoxRelease({ ...release, prerelease: true }, arch));
    release.assets[0].digest = null;
    assert.throws(() => singBoxRelease(release, arch), /SHA-256/);
  }
});

test("runtime accepts static Linux binaries and rejects glibc, wrong architecture and incomplete files", t => {
  const { checkRuntime } = require("./runtime");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hy2-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "core");
  const elf = Buffer.alloc(192);
  elf.set([0x7f, 69, 76, 70, 2, 1]);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(62, 18);
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(1, 64);
  fs.writeFileSync(file, elf);
  assert.equal(checkRuntime(file, "x64"), "static");
  assert.throws(() => checkRuntime(file, "arm64"), /ELF/);
  elf.writeUInt32LE(3, 64);
  elf.writeBigUInt64LE(120n, 72);
  const length = elf.write("/lib64/ld-linux-x86-64.so.2\0", 120);
  elf.writeBigUInt64LE(BigInt(length), 96);
  fs.writeFileSync(file, elf);
  assert.throws(() => checkRuntime(file, "x64"), /ld-linux/);
  fs.writeFileSync(file, elf.subarray(0, 80));
  assert.throws(() => checkRuntime(file, "x64"), /ELF/);
});

test("downloads stay in memory and reject incomplete, oversized or mismatched contents", async () => {
  const { Readable } = require("node:stream");
  const { readDownload } = require("./index");
  const digest = require("node:crypto").createHash("sha256").update("program").digest("hex");
  function read(length, hash = digest) {
    const response = Readable.from([Buffer.from("pro"), Buffer.from("gram")]);
    response.headers = { "content-length": length };
    return readDownload(response, "xy", hash);
  }
  assert.deepEqual(await read("7"), Buffer.from("program"));
  assert.deepEqual(await read(undefined), Buffer.from("program"));
  await assert.rejects(read("8"), /下载不完整/);
  await assert.rejects(read("6"), /下载长度不符/);
  await assert.rejects(read("104857601"), /100 MiB/);
  await assert.rejects(read("7", "0".repeat(64)), /SHA-256/);
});

test("extracts only the requested ZIP and tar.gz members in memory", () => {
  const { extractZip, extractTarGz } = require("./index");
  // ZIP 含未压缩的 README.md 和 Deflate 压缩的 xray。tar.gz 含 test/sing-box。
  const zip = Buffer.from(
    "UEsDBBQAAAAAAM00k12fm+xuBwAAAAcAAAAJAAAAUkVBRE1FLm1kZXhhbXBsZVBLAwQUAAAACADNNJNdhHftkgkAAAAHAAAABAAAAHhyYXkrKMpPL0rMBQBQSwEC" +
    "FAMUAAAAAADNNJNdn5vsbgcAAAAHAAAACQAAAAAAAAAAAAAAgAEAAAAAUkVBRE1FLm1kUEsBAhQDFAAAAAgAzTSTXYR37ZIJAAAABwAAAAQAAAAAAAAAAAAAAIAB" +
    "LgAAAHhyYXlQSwUGAAAAAAIAAgBpAAAAWQAAAAAA", "base64");
  const tar = Buffer.from(
    "H4sIAGImJmsC/+3NMQrCQBQE0D2KFxBXDcl5IkhIoQm7K3h8P1ZiryC+18wwzbRzbbs6X6ftabmnz8ih77pnhvcMw0uPfZ+PwyFtcvqCW21jifv0n9ayTGW8JAAAAAAAAAAAAH7LA10Qt10AKAAA",
    "base64");
  assert.equal(extractZip(zip, "xray").toString(), "program");
  assert.equal(extractZip(zip, "README.md").toString(), "example");
  assert.equal(extractTarGz(tar, "test/sing-box").toString(), "program");
  assert.throws(() => extractZip(zip, "xy"), /找不到/);
  assert.throws(() => extractZip(zip.subarray(0, -1), "xray"), /无效/);
  const entry = zip.lastIndexOf(Buffer.from("PK\x01\x02"));
  zip.writeUInt32LE(104857601, entry + 24);
  assert.throws(() => extractZip(zip, "xray"), /无效/);
});

test("only writes a checked short-name binary and preserves the old version on failure", t => {
  const { installBinary } = require("./index");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hy2-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "xy");
  fs.writeFileSync(bin, "old");
  const elf = Buffer.alloc(120);
  elf.set([0x7f, 69, 76, 70, 2, 1]);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(process.arch === "arm64" ? 183 : 62, 18);
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(1, 64);
  function validate(file) {
    assert.equal(path.basename(file), "xy");
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["xy"]);
    assert.deepEqual(fs.readFileSync(file), elf);
    assert.equal(fs.readFileSync(bin, "utf8"), "old");
  }
  assert.throws(() => installBinary(bin, elf.subarray(0, 70), validate), /ELF/);
  assert.throws(() => installBinary(bin, elf, file => {
    validate(file);
    throw new Error("wrong version");
  }), /wrong version/);
  assert.deepEqual(fs.readdirSync(dir), ["xy"]);
  assert.equal(fs.readFileSync(bin, "utf8"), "old");
  installBinary(bin, elf, validate);
  assert.deepEqual(fs.readdirSync(dir), ["xy"]);
  assert.deepEqual(fs.readFileSync(bin), elf);
  assert.equal(fs.statSync(bin).mode & 0o777, 0o700);
});
