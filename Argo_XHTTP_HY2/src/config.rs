use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use md5::Md5;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    path::{Path, PathBuf},
};
use url::{Url, form_urlencoded};
use uuid::Uuid;

pub struct Config {
    pub data: PathBuf,
    pub site: PathBuf,
    pub domain: String,
    pub dns_token: String,
    pub email: String,
    pub directory: String,
    pub https: Option<u16>,
    pub http: Option<u16>,
    pub hy2: Option<u16>,
    pub password: String,
    pub address: String,
    pub files: bool,
    pub up: u32,
    pub down: u32,
    pub argo: String,
    pub token: String,
    pub connections: u8,
    pub xray: u16,
    pub uuid: String,
    pub route: String,
    pub edge: String,
    pub edge_port: u16,
}

fn dns(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|s| {
            (1..=63).contains(&s.len())
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}
fn address(s: &str) -> Result<String> {
    let raw = s
        .strip_prefix('[')
        .and_then(|v| v.strip_suffix(']'))
        .unwrap_or(s);
    ensure!(
        raw.parse::<IpAddr>().is_ok() || dns(s) || s == "localhost",
        "SERVER_IP/CFIP 必须为 IP 地址或域名"
    );
    Ok(raw.to_owned())
}
fn uri_host(s: &str) -> String {
    if s.contains(':') {
        format!("[{s}]")
    } else {
        s.to_string()
    }
}
fn number(s: &str, name: &str, max: u32) -> Result<u32> {
    ensure!(s.bytes().all(|x| x.is_ascii_digit()), "{name} 必须为正整数");
    let n = s.parse::<u32>().with_context(|| format!("{name} 无效"))?;
    ensure!((1..=max).contains(&n), "{name} 必须为 1 至 {max}");
    Ok(n)
}
// 与旧版 getIdentity 一致，只用于已有部署的兼容默认值。
fn identity(seed: &str) -> (String, String) {
    let raw: [u8; 16] = Md5::digest(format!("{seed}-uuid")).into();
    let id = uuid::Builder::from_random_bytes(raw).into_uuid();
    let secret = Sha256::digest(format!("{seed}-hysteria2"));
    (id.to_string(), hex::encode(&secret[..16]))
}
impl Config {
    pub fn parse(root: &Path, env: &HashMap<String, String>, seed: &str) -> Result<Self> {
        let get = |k: &str| env.get(k).map(|v| v.trim()).unwrap_or("");
        let value = |key: &str, fallback: &str| {
            if get(key).is_empty() {
                fallback.to_string()
            } else {
                get(key).to_string()
            }
        };
        let port = |k: &str, d: &str| number(&value(k, d), k, 65535).map(|v| v as u16);
        let hy2 = match get("HY2_PORT") {
            "" | "0" => None,
            _ => Some(port("HY2_PORT", "")?),
        };
        let token = get("ARGO_AUTH").to_string();
        let argo = get("ARGO_DOMAIN").to_ascii_lowercase();
        ensure!(
            argo.is_empty() || (!token.is_empty() && dns(&argo)),
            "检查 ARGO_DOMAIN 和 ARGO_AUTH"
        );
        ensure!(
            hy2.is_some() || !token.is_empty(),
            "请设置 HY2_PORT 或 ARGO_AUTH"
        );
        let domain = get("CERT_DOMAIN").to_ascii_lowercase();
        let dns_token = get("CF_API_TOKEN").to_string();
        let https = if hy2.is_some() || !domain.is_empty() {
            ensure!(
                dns(&domain) && domain.parse::<IpAddr>().is_err(),
                "CERT_DOMAIN 需要具体域名"
            );
            ensure!(domain != argo, "CERT_DOMAIN 与 ARGO_DOMAIN 必须不同");
            ensure!(!dns_token.is_empty(), "HTTPS 需要 CF_API_TOKEN");
            Some(port(
                "FERRON_HTTPS_PORT",
                &value("CADDY_HTTPS_PORT", &hy2.unwrap_or(443).to_string()),
            )?)
        } else {
            None
        };
        let xray = port("XHTTP_PORT", &value("ARGO_PORT", "8001"))?;
        let http = if token.is_empty() {
            None
        } else {
            let p = port("FERRON_HTTP_PORT", "8080")?;
            ensure!(
                p != xray && https != Some(p) && https != Some(xray),
                "Ferron 与 Xray 的 TCP 端口不能相同"
            );
            ensure!(
                value("ARGO_PROTOCOL", "quic").eq_ignore_ascii_case("quic"),
                "ARGO_PROTOCOL 仅支持 quic"
            );
            Some(p)
        };
        let connections = if http.is_some() {
            number(&value("ARGO_CONNECTIONS", "1"), "ARGO_CONNECTIONS", 4)? as u8
        } else {
            1
        };
        let (id, secret) = identity(seed);
        let uuid = value("UUID", &id).to_ascii_lowercase();
        let parsed = Uuid::parse_str(&uuid).context("UUID 无效")?;
        ensure!(
            parsed.to_string() == uuid
                && parsed.get_version_num() == 4
                && parsed.get_variant() == uuid::Variant::RFC4122,
            "UUID 必须为 UUID v4"
        );
        let password = value("HY2_PASSWORD", &secret);
        ensure!(!password.contains(['\n', '\r']), "HY2_PASSWORD 不能有换行");
        let route = value("XHTTP_PATH", &format!("/{uuid}-xhttp"));
        ensure!(
            http.is_none()
                || (route.starts_with('/')
                    && !route.trim_matches('/').is_empty()
                    && !route.contains(['?', '#', '*', '{', '}', '"', '`', '\\'])
                    && !route.chars().any(|c| c.is_whitespace() || c.is_control())),
            "XHTTP_PATH 需要非根路径，不能有空白或特殊分隔符"
        );
        let site = root.join(value("SITE_ROOT", &value("ARGO_SITE_ROOT", "site")));
        let data = root.join(".tmp");
        for p in [&site, &data] {
            let s = p.to_str().context("路径需要 UTF-8")?;
            ensure!(
                !s.contains(['{', '}']) && !s.chars().any(char::is_control),
                "目录不能带占位符或控制符"
            );
        }
        let email = get("ACME_EMAIL").to_string();
        ensure!(
            email.is_empty()
                || (!email.contains(['{', '}', '"'])
                    && !email.chars().any(|c| c.is_control() || c.is_whitespace())
                    && email
                        .split_once('@')
                        .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty() && !b.contains('@'))),
            "ACME_EMAIL 无效"
        );
        let directory = Url::parse(&value(
            "ACME_DIRECTORY_URL",
            "https://acme-v02.api.letsencrypt.org/directory",
        ))
        .context("ACME_DIRECTORY_URL 无效")?;
        ensure!(
            directory.scheme() == "https"
                && directory.has_host()
                && !directory.as_str().contains(['{', '}']),
            "ACME_DIRECTORY_URL 需要 HTTPS"
        );
        let target = get("HY2_MASQUERADE_URL").to_ascii_lowercase();
        let files = target == "file";
        if hy2.is_some() && !files && !target.is_empty() {
            let v = target.strip_suffix('/').unwrap_or(&target);
            let p = https.unwrap();
            ensure!(
                v == format!("https://{domain}:{p}")
                    || (p == 443 && v == format!("https://{domain}")),
                "HY2_MASQUERADE_URL 仅允许本站 HTTPS 根地址、file 或留空"
            );
        }
        let rate = |k: &str| {
            if hy2.is_some() {
                number(&value(k, "1000"), k, i32::MAX as u32)
            } else {
                Ok(1000)
            }
        };
        let server = if hy2.is_some() && !get("SERVER_IP").is_empty() {
            address(get("SERVER_IP"))?
        } else {
            String::new()
        };
        let (edge, edge_port) = if argo.is_empty() {
            (String::new(), 443)
        } else {
            (
                address(&value("CFIP", "www.teamviewer.com"))?,
                port("CFPORT", "443")?,
            )
        };
        Ok(Self {
            data,
            site,
            domain,
            dns_token,
            email,
            directory: directory.to_string(),
            https,
            http,
            hy2,
            password,
            address: server,
            files,
            up: rate("HY2_UP_MBPS")?,
            down: rate("HY2_DOWN_MBPS")?,
            argo,
            token,
            connections,
            xray,
            uuid,
            route,
            edge,
            edge_port,
        })
    }
    pub fn xray_json(&self) -> Value {
        json!({"inbounds":[{"listen":"127.0.0.1","port":self.xray,"protocol":"vless",
 "settings":{"clients":[{"id":self.uuid}],"decryption":"none"},
 "streamSettings":{"network":"xhttp","security":"none","xhttpSettings":{"path":self.route,"mode":"auto"}}}],
 "outbounds":[{"protocol":"freedom"}]})
    }
    pub fn server_json(&self, tls: &Path) -> Value {
        let mut origin = format!("https://{}", self.domain);
        if let Some(p) = self.https
            && p != 443
        {
            origin.push_str(&format!(":{p}"))
        }
        let mask = if self.files {
            json!({"type":"file","directory":self.site})
        } else {
            json!({"type":"proxy","url":origin,"rewrite_host":true})
        };
        json!({"inbounds":[{"type":"hysteria2","tag":"hy2-in","listen":"::","listen_port":self.hy2,
 "users":[{"password":self.password}],"ignore_client_bandwidth":false,"masquerade":mask,
 "tls":{"enabled":true,"alpn":["h3"],"certificate_path":tls.join("fullchain.pem"),"key_path":tls.join("privkey.pem")}}]})
    }
    pub fn client_json(&self) -> Value {
        json!({"outbounds":[{"type":"hysteria2","tag":"hy2-out","server":self.address,"server_port":self.hy2,
 "password":self.password,"up_mbps":self.up,"down_mbps":self.down,"disable_chrome_parrot":false,
 "tls":{"enabled":true,"server_name":self.domain,"alpn":["h3"]}}]})
    }
    pub fn subscription(&self) -> Option<String> {
        let mut links = vec![];
        if let Some(port) = self.hy2 {
            const SAFE: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
                .remove(b'-')
                .remove(b'_')
                .remove(b'.')
                .remove(b'!')
                .remove(b'~')
                .remove(b'*')
                .remove(b'\'')
                .remove(b'(')
                .remove(b')');
            links.push(format!(
                "hysteria2://{}@{}:{port}?sni={}&insecure=0#Hysteria2",
                utf8_percent_encode(&self.password, SAFE),
                uri_host(&self.address),
                self.domain
            ));
        }
        if !self.argo.is_empty() {
            let query = form_urlencoded::Serializer::new(String::new())
                .extend_pairs([
                    ("encryption", "none"),
                    ("security", "tls"),
                    ("alpn", "h3"),
                    ("sni", &self.argo),
                    ("fp", "chrome"),
                    ("type", "xhttp"),
                    ("mode", "auto"),
                    ("host", &self.argo),
                    ("path", &self.route),
                ])
                .finish();
            links.push(format!(
                "vless://{}@{}:{}?{query}#Argo-XHTTP-Xray",
                self.uuid,
                uri_host(&self.edge),
                self.edge_port
            ));
        }
        (!links.is_empty()).then(|| format!("{}\n", STANDARD.encode(links.join("\n"))))
    }
    pub fn ferron(&self) -> String {
        let mut kdl = format!(
            r#"snippet "common" {{
  protocols "h1" "h2"
  error_log_stderr #true
}}
snippet "site" {{
  root {}
}}
"#,
            json!(self.site)
        );
        if let Some(port) = self.https {
            let dir = self.data.join("ferron-tls");
            let contact = if self.email.is_empty() {
                String::new()
            } else {
                format!("  auto_tls_contact {}\n", json!(self.email))
            };
            kdl += &format!(
                r#"snippet "https-listener" {{
  use "common"
  default_http_port #null
  default_https_port {port}
}}
snippet "https-site" {{
  use "site"
  auto_tls #true
  auto_tls_cache {}
  auto_tls_directory {}
  auto_tls_challenge "dns-01" provider="cloudflare" api_key="{{env:CF_API_TOKEN}}"
{contact}  auto_tls_save_data {} {}
}}
"#,
                json!(dir.join("acme")),
                json!(self.directory),
                json!(dir.join(format!("{}.crt", self.domain))),
                json!(dir.join(format!("{}.key", self.domain)))
            );
        }
        if let Some(port) = self.http {
            kdl += &format!(
                r#"snippet "http-listener" {{
  use "common"
  listen_ip "127.0.0.1"
  default_http_port {port}
  default_https_port #null
  buffer_request #null
  buffer_response #null
}}
snippet "http-site" {{
  use "site"
  auto_tls #false
  location {} remove_base=#false {{
    proxy "http://127.0.0.1:{}"
    proxy_http2_only #true
    proxy_keepalive #true
  }}
}}
"#,
                json!(self.route),
                self.xray
            );
        }
        kdl
    }
    // Ferron 2 的 listen_ip 对整个进程生效。两个实例各选用同一文件中的一组片段。
    pub fn wrapper(&self, tls: bool) -> String {
        let (mode, host) = if tls {
            ("https", json!(self.domain).to_string())
        } else {
            ("http", "*".into())
        };
        let mut file = String::new();
        for c in self.data.join("ferron.kdl").to_string_lossy().chars() {
            if matches!(c, '?' | '*' | '[' | ']') {
                file.push_str(&format!("[{c}]"))
            } else {
                file.push(c)
            }
        }
        format!(
            "include {}\nglobals {{\n  use \"{mode}-listener\"\n}}\n{host} {{\n  use \"{mode}-site\"\n}}\n",
            json!(file)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn config(extra: &[(&str, &str)]) -> Result<Config> {
        let vars = [
            ("HY2_PORT", "443"),
            ("CERT_DOMAIN", "HY2.example.com"),
            ("CF_API_TOKEN", "private-dns"),
            ("ARGO_AUTH", "private-argo"),
            ("ARGO_DOMAIN", "tunnel.example.com"),
            ("SERVER_IP", "192.0.2.1"),
        ]
        .iter()
        .chain(extra)
        .map(|&(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        Config::parse(Path::new("/app"), &vars, "sample-vps")
    }
    #[test]
    fn compatible_hostname_defaults() {
        let c = config(&[]).unwrap();
        assert_eq!(c.uuid, "dbf9ab46-fd28-4dea-8930-670d119d97d4");
        assert_eq!(c.password, "c9b7bb088b8dbb048c334e7a9976a8de");
    }
    #[test]
    fn shared_ferron_site() {
        let c = config(&[]).unwrap();
        let k = c.ferron();
        assert_eq!(k.matches("root \"/app/site\"").count(), 1);
        assert_eq!(k.matches("use \"site\"").count(), 2);
        assert!(k.contains("protocols \"h1\" \"h2\"") && !k.contains("h3"));
        assert!(k.contains("listen_ip \"127.0.0.1\"") && k.contains("default_http_port 8080"));
        assert!(k.contains("dns-01") && k.contains("{env:CF_API_TOKEN}"));
        assert!(!k.contains("private-") && !k.contains(&c.argo));
        for tls in [true, false] {
            assert!(
                c.wrapper(tls)
                    .starts_with("include \"/app/.tmp/ferron.kdl\"")
            );
            assert_eq!(c.wrapper(tls).contains(&c.domain), tls);
        }
    }
    #[test]
    fn loopback_xray_route() {
        let c = config(&[("XHTTP_PATH", "/custom"), ("ARGO_PORT", "10001")]).unwrap();
        let x = &c.xray_json()["inbounds"][0];
        assert_eq!(x["settings"]["clients"][0]["id"], c.uuid);
        assert_eq!(x["streamSettings"]["xhttpSettings"]["path"], "/custom");
        assert_eq!(x["listen"], "127.0.0.1");
        assert_eq!(x["port"], 10001);
        assert!(c.ferron().contains("http://127.0.0.1:10001"));
        assert!(
            !c.ferron()
                .split("snippet \"http-listener\"")
                .next()
                .unwrap()
                .contains("/custom")
        );
    }
    #[test]
    fn hy2_uses_current_https_origin() {
        for (extra, url) in [
            (vec![], "https://hy2.example.com"),
            (
                vec![("CADDY_HTTPS_PORT", "8443")],
                "https://hy2.example.com:8443",
            ),
            (
                vec![("CADDY_HTTPS_PORT", "8443"), ("FERRON_HTTPS_PORT", "9443")],
                "https://hy2.example.com:9443",
            ),
        ] {
            let c = config(&extra).unwrap();
            let h = &c.server_json(Path::new("/tls"))["inbounds"][0];
            assert_eq!(
                h["masquerade"],
                json!({"type":"proxy","url":url,"rewrite_host":true})
            );
            assert_eq!(h["tls"]["certificate_path"], "/tls/fullchain.pem");
            assert_eq!(h["listen_port"], 443);
        }
    }
    #[test]
    fn shared_file_mode() {
        let c = config(&[("HY2_MASQUERADE_URL", "file"), ("SITE_ROOT", "public")]).unwrap();
        assert_eq!(
            c.server_json(&c.data)["inbounds"][0]["masquerade"],
            json!({"type":"file","directory":"/app/public"})
        );
    }
    #[test]
    fn tunnel_without_certificate_or_subscription() {
        let c = config(&[
            ("HY2_PORT", "0"),
            ("CERT_DOMAIN", ""),
            ("CF_API_TOKEN", ""),
            ("ARGO_DOMAIN", ""),
        ])
        .unwrap();
        assert!(c.https.is_none() && c.hy2.is_none() && c.http.is_some());
        assert!(c.subscription().is_none() && !c.ferron().contains("dns-01"));
    }
    #[test]
    fn tunnel_with_https() {
        let c = config(&[("HY2_PORT", "")]).unwrap();
        assert!(c.hy2.is_none() && c.http.is_some());
        assert_eq!(c.https, Some(443));
        assert!(links(c).starts_with("vless://"));
    }
    #[test]
    fn hy2_without_tunnel() {
        let c = config(&[("ARGO_AUTH", ""), ("ARGO_DOMAIN", "")]).unwrap();
        assert!(c.http.is_none() && !c.ferron().contains("proxy"));
        assert!(links(c).ends_with("#Hysteria2"));
    }
    fn links(c: Config) -> String {
        String::from_utf8(STANDARD.decode(c.subscription().unwrap().trim()).unwrap()).unwrap()
    }
    #[test]
    fn ipv6_and_subscription_encoding() {
        let c = config(&[
            ("SERVER_IP", "2001:db8::1"),
            ("CFIP", "[::1]"),
            ("HY2_PASSWORD", "a@b%?#/"),
            ("XHTTP_PATH", "/test+one"),
        ])
        .unwrap();
        let text = links(c);
        assert!(text.starts_with("hysteria2://a%40b%25%3F%23%2F@[2001:db8::1]:443?sni=hy2.example.com&insecure=0#Hysteria2\nvless://"));
        assert!(text.contains("@[::1]:443?") && text.contains("path=%2Ftest%2Bone"));
    }
    #[test]
    fn client_bandwidth() {
        let c = config(&[("HY2_UP_MBPS", "12"), ("HY2_DOWN_MBPS", "23")]).unwrap();
        let h = &c.client_json()["outbounds"][0];
        assert_eq!(h["up_mbps"], 12);
        assert_eq!(h["down_mbps"], 23);
        assert_eq!(h["disable_chrome_parrot"], false);
        assert_eq!(h["tls"]["server_name"], c.domain);
    }
    #[test]
    fn invalid_settings() {
        for pair in [
            ("CERT_DOMAIN", "*.example.com"),
            ("CERT_DOMAIN", "tunnel.example.com"),
            ("CF_API_TOKEN", ""),
            ("HY2_PORT", "65536"),
            ("HY2_UP_MBPS", "0"),
            ("HY2_PASSWORD", "x\ny"),
            ("ARGO_AUTH", ""),
            ("ARGO_PROTOCOL", "http2"),
            ("ARGO_CONNECTIONS", "5"),
            ("FERRON_HTTP_PORT", "8001"),
            ("XHTTP_PORT", "443"),
            ("FERRON_HTTPS_PORT", "8080"),
            ("UUID", "bad"),
            ("XHTTP_PATH", "/"),
            ("XHTTP_PATH", "/{env:X}"),
            ("XHTTP_PATH", "/x?q"),
            ("SITE_ROOT", "{env:X}"),
            ("ACME_DIRECTORY_URL", "http://example.com"),
            ("HY2_MASQUERADE_URL", "https://hy2.example.com/x"),
            ("HY2_MASQUERADE_URL", "https://example.com"),
        ] {
            assert!(config(&[pair]).is_err(), "{pair:?}");
        }
        assert!(Config::parse(Path::new("/app"), &HashMap::new(), "test").is_err());
    }
}
