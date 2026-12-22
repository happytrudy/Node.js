"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { buildConfig, buildLinks, buildFerronConfig, ferronRelease, buildHy2Client, singBoxRelease, findCertificate, xrayRelease, services, generateScripts, cloudflaredRelease, parsePort, validUuid, getIdentity } = require("./index");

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

test("only sing-box serves HY2 with Ferron TLS and the shared site", () => {
  const settings = buildConfig(env, { filePath: "/srv/argo/.tmp" });
  assert.deepEqual(settings.xrayConfig.inbounds.map(i => i.protocol), ["vless"]);
  const [hy2] = settings.singBoxConfig.inbounds;
  assert.equal(hy2.type, "hysteria2");
  assert.equal(hy2.listen_port, 4433);
  assert.deepEqual(hy2.users, [{ password: env.HY2_PASSWORD }]);
  assert.equal(hy2.ignore_client_bandwidth, false);
  assert.deepEqual(hy2.masquerade, {
    type: "proxy", url: "https://hy2.example.com:4433", rewrite_host: true,
  });
  assert.deepEqual(hy2.tls, {
    enabled: true, alpn: ["h3"],
    certificate_path: "/srv/argo/.tmp/ferron-tls/hy2.example.com.crt",
    key_path: "/srv/argo/.tmp/ferron-tls/hy2.example.com.key",
  });
  assert.match(buildFerronConfig(settings), /auto_tls_directory "https:\/\/acme-v02\.api\.letsencrypt\.org\/directory"/);
  assert.match(buildFerronConfig(settings), /auto_tls_contact "admin@example.com"/);
});

test("HY2 only proxies to the current Ferron HTTPS origin and can still use local files", () => {
  function masquerade(options) {
    return buildConfig({ ...env, ...options }).singBoxConfig.inbounds[0].masquerade;
  }
  for (const HY2_MASQUERADE_URL of ["", "https://hy2.example.com", "https://HY2.example.com:443/"]) {
    assert.deepEqual(masquerade({ FERRON_HTTPS_PORT: "443", HY2_MASQUERADE_URL }), {
      type: "proxy", url: "https://hy2.example.com", rewrite_host: true,
    });
  }
  assert.deepEqual(masquerade({ HY2_MASQUERADE_URL: "file", SITE_ROOT: "/srv/site" }), {
    type: "file", directory: "/srv/site",
  });
  for (const HY2_MASQUERADE_URL of [
    "http://hy2.example.com:4433", "https://hy2.example.com", "https://tunnel.example.com:4433",
    "https://user@hy2.example.com:4433", "https://hy2.example.com:4433/path", "https://hy2.example.com:4433?x",
  ]) assert.throws(() => masquerade({ HY2_MASQUERADE_URL }), /HY2_MASQUERADE_URL/);
  assert.throws(() => buildConfig({ ...env, ARGO_DOMAIN: env.CERT_DOMAIN.toUpperCase() }), /must be different/);
  assert.throws(() => masquerade({ ARGO_DOMAIN: env.CERT_DOMAIN, HY2_MASQUERADE_URL: "file" }), /must be different/);
});

test("validates the Ferron certificate, expiration, hostname and private key before launching", t => {
  const filePath = fs.mkdtempSync(path.join(os.tmpdir(), "hy2-cert-"));
  t.after(() => fs.rmSync(filePath, { recursive: true, force: true }));
  const settings = buildConfig(env, { filePath });
  const dir = settings.certDir;
  fs.mkdirSync(dir, { recursive: true });
  const crt = path.join(dir, `${env.CERT_DOMAIN}.crt`);
  const key = path.join(dir, `${env.CERT_DOMAIN}.key`);
  function issue(domain, days) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", String(days), "-subj", `/CN=${domain}`, "-addext", `subjectAltName=DNS:${domain}`,
      "-keyout", key, "-out", crt], { stdio: "ignore" });
  }
  const find = () => findCertificate(dir, env.CERT_DOMAIN);
  assert.equal(find(), null);
  issue(env.ARGO_DOMAIN, 1);
  assert.equal(find(), null);
  issue(env.CERT_DOMAIN, 1);
  const first = find();
  assert.ok(first);
  assert.equal(findCertificate(dir, env.CERT_DOMAIN, first.expires + 1000), null);
  issue(env.CERT_DOMAIN, 2);
  const second = find();
  assert.ok(second && second.expires > first.expires);
  fs.writeFileSync(key, first.key);
  assert.equal(find(), null);
  fs.writeFileSync(key, second.key);
  assert.ok(find());
  fs.writeFileSync(crt, "incomplete");
  assert.equal(find(), null);
});

test("Xray binds VLESS over XHTTP to loopback with the subscription UUID and path", () => {
  const settings = buildConfig(env);
  const [inbound] = settings.xrayConfig.inbounds;
  assert.equal(inbound.listen, "127.0.0.1");
  assert.equal(inbound.port, 8001);
  assert.equal(inbound.protocol, "vless");
  assert.deepEqual(inbound.settings, { clients: [{ id: env.UUID }], decryption: "none" });
  assert.equal(inbound.streamSettings.network, "xhttp");
  assert.deepEqual(inbound.streamSettings.sockopt, {
    trustedXForwardedFor: ["X-Forwarded-For", "CF-Connecting-IP"],
  });
  assert.deepEqual(inbound.streamSettings.xhttpSettings, { path: `/${env.UUID}-xhttp`, mode: "auto" });
  assert.ok(!JSON.stringify(inbound).includes(env.HY2_PASSWORD));
  for (const secret of [env.CF_API_TOKEN, env.ARGO_AUTH]) {
    assert.ok(!JSON.stringify(settings.xrayConfig).includes(secret));
  }
});

test("Ferron shares a single site and separates public HTTPS from loopback HTTP", () => {
  const settings = buildConfig({
    ...env, XHTTP_PATH: "/edge", XHTTP_PORT: "8002", FERRON_HTTPS_PORT: "9443", SITE_ROOT: "./web",
  });
  const config = buildFerronConfig(settings);
  assert.equal(settings.siteRoot, path.join(__dirname, "web"));
  assert.equal(settings.singBoxConfig.inbounds[0].masquerade.url, "https://hy2.example.com:9443");
  assert.equal(config.split(`root ${JSON.stringify(settings.siteRoot)}`).length, 2);
  assert.equal(config.match(/use "site"/g).length, 2);
  assert.equal(config.match(/^globals \{/gm).length, 1);
  assert.doesNotMatch(config, /listen_ip/);
  assert.match(config, /protocols "h1" "h2"/);
  assert.doesNotMatch(config, /"h3"/);
  const [secure, local] = config.split('"127.0.0.1:8080" {');
  assert.match(secure, /default_http_port 8080\s+default_https_port 9443/);
  assert.ok(secure.includes('"hy2.example.com:9443" {'));
  assert.match(secure, /auto_tls_challenge "dns-01" provider="cloudflare" api_key="\{env:CF_API_TOKEN\}"/);
  assert.ok(secure.includes(`auto_tls_save_data "${settings.certDir}/hy2.example.com.crt" "${settings.certDir}/hy2.example.com.key"`));
  assert.doesNotMatch(secure, /proxy|location/);
  assert.match(local, /allow "127\.0\.0\.1"/);
  assert.match(local, /auto_tls #false/);
  assert.match(local, /location "\/edge" remove_base=#false \{\s+proxy "http:\/\/127\.0\.0\.1:8002"\s+proxy_http2_only #true/);
  assert.doesNotMatch(local, /CF_API_TOKEN|dns-01/);
  for (const secret of [env.ARGO_DOMAIN, env.CF_API_TOKEN, env.ARGO_AUTH]) assert.ok(!config.includes(secret));
  const ferron = services(settings).filter(item => item.bin.endsWith("/fr"));
  assert.equal(ferron.length, 1);
  assert.equal(ferron[0].name, "ferron");
  assert.deepEqual(ferron[0].args, ["-c", path.join(__dirname, ".tmp", "ferron.kdl")]);
});

test("Ferron TCP ports are distinct, support the old port and can share the HY2 UDP number", () => {
  assert.equal(buildConfig(env).httpsPort, 4433);
  assert.equal(buildConfig({ ...env, HY2_PORT: "443", CADDY_HTTPS_PORT: "9443" }).httpsPort, 9443);
  assert.equal(buildConfig({ ...env, CADDY_HTTPS_PORT: "9443", FERRON_HTTPS_PORT: "443" }).httpsPort, 443);
  for (const invalid of [
    { FERRON_HTTPS_PORT: "8001" }, { FERRON_HTTP_PORT: "8001" }, { FERRON_HTTP_PORT: "4433" },
    { FERRON_HTTP_PORT: "0" }, { FERRON_HTTP_PORT: "65536" },
  ]) assert.throws(() => buildConfig({ ...env, ...invalid }), /FERRON_HTTP_PORT/);
});

test("Ferron downloads the pinned musl release for each architecture", () => {
  for (const [arch, target] of [["x64", "x86_64"], ["arm64", "aarch64"]]) {
    const release = ferronRelease(arch);
    assert.equal(release.url, `https://github.com/ferronweb/ferron/releases/download/2.8.1/ferron-2.8.1-${target}-unknown-linux-musl.zip`);
    assert.match(release.sha256, /^[a-f0-9]{64}$/);
  }
  assert.throws(() => ferronRelease("ia32"));
});

test("Argo can run with only a local HTTP site and no DNS token", () => {
  const settings = buildConfig({ ARGO_AUTH: "tunnel", FERRON_HTTP_PORT: "9080" });
  assert.equal(settings.httpsPort, null);
  assert.equal(settings.httpPort, 9080);
  assert.doesNotMatch(buildFerronConfig(settings), /https-site|CF_API_TOKEN|auto_tls_cache/);
  assert.match(buildFerronConfig(settings), /listen_ip "127\.0\.0\.1"\s+default_http_port 9080\s+default_https_port #null/);
  assert.ok(buildFerronConfig(settings).includes('"127.0.0.1:9080" {'));
  assert.throws(() => buildConfig({ ARGO_AUTH: "tunnel", CERT_DOMAIN: env.CERT_DOMAIN }), /CF_API_TOKEN/);
});

test("Argo alone uses the Ferron certificate domain without HY2 credentials", () => {
  const settings = buildConfig({ ...env, HY2_PORT: "0", HY2_MASQUERADE_URL: "unused" });
  assert.deepEqual(settings.xrayConfig.inbounds.map(i => i.protocol), ["vless"]);
  assert.ok(!JSON.stringify(settings.xrayConfig).includes(env.HY2_PASSWORD));
  assert.equal(settings.singBoxConfig, null);
  assert.equal(settings.certDomain, env.CERT_DOMAIN);
  assert.ok(!buildFerronConfig(settings).includes(env.ARGO_DOMAIN));

  assert.equal(settings.httpsPort, 443);
  assert.deepEqual(buildLinks(settings, "", "cdn.example.com", 443).map(link => new URL(link).protocol), ["vless:"]);
});

test("ARGO_AUTH alone enables the tunnel without a CDN domain or a bogus XHTTP link", () => {
  for (const HY2_PORT of ["0", "443"]) {
    const settings = buildConfig({ ...env, HY2_PORT, ARGO_DOMAIN: "" });
    assert.equal(settings.enableArgo, true);
    assert.equal(settings.xrayConfig.inbounds.length, 1);
    assert.equal(buildFerronConfig(settings), buildFerronConfig(buildConfig({ ...env, HY2_PORT })));
    assert.deepEqual(buildLinks(settings, "192.0.2.1").map(link => new URL(link).protocol),
      HY2_PORT === "0" ? [] : ["hysteria2:"]);
  }
});

test("Hysteria2 alone uses sing-box without a tunnel", () => {
  const settings = buildConfig({ ...env, ARGO_DOMAIN: "", ARGO_AUTH: "" });
  assert.deepEqual(settings.xrayConfig.inbounds, []);
  assert.equal(settings.singBoxConfig.inbounds.length, 1);
  assert.equal(settings.singBoxConfig.inbounds[0].masquerade.url, "https://hy2.example.com:4433");
  assert.doesNotMatch(buildFerronConfig(settings), /proxy|127\.0\.0\.1/);
  assert.match(buildFerronConfig(settings), /default_http_port #null\s+default_https_port 4433/);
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
  for (const XHTTP_PATH of ["/", "//", "/edge*", "/edge{", '/edge"', "/edge\\", "/edge\npath"]) {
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
  assert.equal(xhttp.searchParams.get("sni"), env.ARGO_DOMAIN);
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
  elf.writeUInt32LE(2, 64);
  elf.writeBigUInt64LE(120n, 72);
  elf.writeBigUInt64LE(32n, 96);
  elf.writeBigUInt64LE(7n, 120);
  assert.equal(checkRuntime(elf, "x64"), "static");
  elf.writeBigUInt64LE(1n, 120);
  assert.throws(() => checkRuntime(elf, "x64"), /ELF/);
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

test("s6_services contains executable scripts for enabled services and no embedded credentials", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "s6 test '"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "s6_services");
  const tokens = { CF_API_TOKEN: env.CF_API_TOKEN, TUNNEL_TOKEN: env.ARGO_AUTH };
  const render = options => generateScripts(services(buildConfig(options, { filePath: root })), tokens, dir, root);
  for (const name of ["ferron-http", "ferron-https"]) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    for (const action of ["run", "pause", "resume"]) fs.writeFileSync(path.join(dir, name, action), "old");
  }
  fs.writeFileSync(path.join(root, "ferron-https.token"), "old");
  render(env);
  assert.ok(!fs.existsSync(path.join(root, "ferron-https.token")));
  const entries = fs.readdirSync(dir).sort();
  assert.deepEqual(entries, ["cloudflared", "ferron", "sing-box", "xray"]);
  for (const name of entries) {
    const service = path.join(dir, name);
    assert.deepEqual(fs.readdirSync(service).sort(), ["pause", "resume", "run"]);
    for (const action of ["run", "pause", "resume"]) {
      const script = path.join(service, action);
      const src = fs.readFileSync(script, "utf8");
      assert.equal(fs.statSync(script).mode & 0o777, 0o700);
      assert.ok(!src.includes(env.CF_API_TOKEN) && !src.includes(env.ARGO_AUTH) && !src.includes(env.HY2_PASSWORD));
      execFileSync("/bin/sh", ["-n", script]);
      if (action === "run") assert.match(src, /^exec '/m);
      else assert.ok(src.includes("s6-svc " + (action === "pause" ? "-p" : "-c")));
    }
  }
  for (const name of ["cloudflared", "ferron"]) {
    const file = path.join(root, name + ".token");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), name === "cloudflared" ? env.ARGO_AUTH : env.CF_API_TOKEN);
  }
  const script = path.join(dir, "xray", "run");
  fs.writeFileSync(script, "obsolete");
  render({ ARGO_AUTH: env.ARGO_AUTH });
  assert.deepEqual(fs.readdirSync(dir).sort(), ["cloudflared", "ferron", "xray"]);
  assert.match(fs.readFileSync(script, "utf8"), /xray\.json/);
  assert.ok(!fs.existsSync(path.join(root, "ferron.token")));
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "ferron", "run"), "utf8"), /ferron\.token/);
  render({ ...env, ARGO_AUTH: "", ARGO_DOMAIN: "" });
  assert.deepEqual(fs.readdirSync(dir).sort(), ["ferron", "sing-box"]);
  assert.ok(!fs.existsSync(path.join(root, "cloudflared.token")));
});

test("cloudflared downloads require matching official release URL and SHA-256", () => {
  for (const cpu of ["amd64", "arm64"]) {
    const name = "cloudflared-linux-" + cpu;
    const url = "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/" + name;
    const asset = { name, browser_download_url: url, digest: "sha256:" + "c".repeat(64) };
    const release = { tag_name: "2026.12.2", assets: [asset] };
    const read = () => cloudflaredRelease(release, cpu === "amd64" ? "x64" : cpu);
    assert.equal(read().url, url);
    asset.browser_download_url = url + ".bak";
    assert.throws(read, /下载地址/);
    asset.digest = null;
    assert.throws(read, /SHA-256/);
  }
});
