use crate::{Config, checked_json, command, private_dir, remove, write};
use anyhow::{Context, Result, ensure};
use nix::{
    sys::signal::{Signal, kill},
    unistd::Pid,
};
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, ServerName, pem::PemObject},
    sign::CertifiedKey,
};
use sha2::{Digest, Sha256};
use signal_hook::{
    consts::{SIGINT, SIGTERM},
    flag,
};
use std::{
    fs,
    io::{BufRead, BufReader},
    os::unix::fs::symlink,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use x509_parser::prelude::FromDer;

fn edge_name(code: &str) -> &str {
    match code.trim_end_matches(|c: char| c.is_ascii_digit()) {
        "HKG" => "香港",
        "TPE" => "台湾",
        "NRT" => "东京",
        "HND" => "东京",
        "KIX" => "大阪",
        "ICN" => "韩国",
        "SIN" => "新加坡",
        "BKK" => "泰国",
        "MNL" => "菲律宾",
        "SGN" => "越南",
        "LAX" => "洛杉矶",
        "DFW" => "达拉斯",
        "SJC" => "圣何塞",
        "SEA" => "西雅图",
        "JFK" => "纽约",
        "ORD" => "芝加哥",
        "LHR" => "伦敦",
        "FRA" => "法兰克福",
        "CDG" => "巴黎",
        "AMS" => "阿姆斯特丹",
        "HEL" => "赫尔辛基",
        _ => code,
    }
}

struct Service {
    label: &'static str,
    cmd: Command,
    child: Option<Child>,
    next: Instant,
}
impl Service {
    fn new(label: &'static str, cmd: Command) -> Self {
        Self {
            label,
            cmd,
            child: None,
            next: Instant::now(),
        }
    }
    fn signal(&self, sig: Signal) -> Result<()> {
        if let Some(p) = &self.child {
            kill(Pid::from_raw(p.id() as i32), sig)?;
        }
        Ok(())
    }
    fn poll(&mut self) -> Result<()> {
        if let Some(p) = &mut self.child {
            if let Some(status) = p.try_wait()? {
                eprintln!("[{}] 退出 ({status})，3 秒后重启", self.label);
                self.child = None;
                self.next = Instant::now() + Duration::from_secs(3);
            }
        } else if Instant::now() >= self.next {
            self.next = Instant::now() + Duration::from_secs(3);
            let mut p = self.cmd.spawn()?;
            if let Some(log) = p.stderr.take() {
                // 仅提取连接事件，避免将 cloudflared 的完整参数和日志写入控制台。
                thread::spawn(move || {
                    for line in BufReader::new(log).lines().map_while(Result::ok) {
                        if let Some(code) = line.split_whitespace().find_map(|s| {
                            s.strip_prefix("location=")
                                .or_else(|| s.strip_prefix("region="))
                        }) {
                            let region: String = code
                                .trim_start_matches('"')
                                .chars()
                                .take_while(char::is_ascii_alphanumeric)
                                .take(6)
                                .map(|c| c.to_ascii_uppercase())
                                .collect();
                            if region.len() >= 3 {
                                eprintln!(
                                    "[Argo] 已连接 Cloudflare 边缘节点 {region}（{}）",
                                    edge_name(&region)
                                );
                            }
                        }
                    }
                });
            }
            self.child = Some(p);
        }
        Ok(())
    }
}

fn validate_pair(domain: &str, chain: &[u8], key: &[u8]) -> Result<()> {
    let certs = CertificateDer::pem_slice_iter(chain).collect::<Result<Vec<_>, _>>()?;
    let leaf = certs.first().context("证书链为空")?;
    let (_, cert) = x509_parser::certificate::X509Certificate::from_der(leaf)
        .map_err(|_| anyhow::anyhow!("无法解析证书"))?;
    ensure!(cert.validity().is_valid(), "证书不在有效期内");
    webpki::EndEntityCert::try_from(leaf)?
        .verify_is_valid_for_subject_name(&ServerName::try_from(domain)?)?;
    let provider =
        rustls::crypto::CryptoProvider::get_default().context("TLS provider 未初始化")?;
    CertifiedKey::from_der(certs, PrivateKeyDer::from_pem_slice(key)?, provider)?.keys_match()?;
    Ok(())
}

fn switch(live: &Path, target: &Path) -> Result<()> {
    let staging = live.with_extension("next");
    remove(&staging)?;
    symlink(target, &staging)?;
    fs::rename(staging, live)?;
    Ok(())
}

// 只发布完整且匹配的证书对。配置检查失败时恢复原链接。
fn refresh(c: &Config, service: &Service, generation: &mut Option<[u8; 32]>) -> Result<bool> {
    let dir = c.data.join("ferron-tls");
    let crt = dir.join(format!("{}.crt", c.domain));
    let pem = dir.join(format!("{}.key", c.domain));
    if !crt.try_exists()? || !pem.try_exists()? {
        return Ok(false);
    }
    let chain = fs::read(crt)?;
    let key = fs::read(pem)?;
    validate_pair(&c.domain, &chain, &key)?;
    let hash: [u8; 32] = Sha256::new()
        .chain_update(&chain)
        .chain_update(&key)
        .finalize()
        .into();
    if *generation == Some(hash) {
        return Ok(true);
    }
    let live = c.data.join("hy2-tls");
    let old = match fs::read_link(&live) {
        Ok(v) => Some(v),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let next = if old.as_deref() == Some(Path::new("hy2-tls-a")) {
        "hy2-tls-b"
    } else {
        "hy2-tls-a"
    };
    let dest = c.data.join(next);
    private_dir(&dest)?;
    write(&dest.join("fullchain.pem"), chain)?;
    write(&dest.join("privkey.pem"), key)?;
    switch(&live, Path::new(next))?;
    if let Err(e) = checked_json(c, "sb", "sing-box.json", c.server_json(&live)) {
        match old {
            Some(previous) => switch(&live, &previous)?,
            None => remove(&live)?,
        }
        return Err(e);
    }
    if generation.is_some() {
        service.signal(Signal::SIGHUP)?;
        eprintln!("[证书] 已更新 sing-box TLS 配置");
    } else {
        eprintln!("[sing-box] 已启用 Hysteria2 UDP {}", c.hy2.unwrap());
    }
    *generation = Some(hash);
    Ok(true)
}

fn services(c: &Config) -> Vec<Service> {
    let mut group = Vec::new();
    let ferron = |tls| {
        let mut cmd = command(&c.data.join("fr"));
        cmd.args(["--config-string", &c.wrapper(tls)]);
        if tls {
            cmd.env("CF_API_TOKEN", &c.dns_token);
        }
        cmd
    };
    if c.https.is_some() {
        group.push(Service::new("Ferron HTTPS", ferron(true)))
    }
    if c.http.is_some() {
        let mut xy = command(&c.data.join("xy"));
        xy.args(["run", "-c"]).arg(c.data.join("xray.json"));
        group.push(Service::new("Xray", xy));
        group.push(Service::new("Ferron HTTP", ferron(false)));
        let mut cf = command(&c.data.join("cf"));
        cf.args([
            "tunnel",
            "--no-autoupdate",
            "--retries",
            "5",
            "--grace-period",
            "1s",
            "--protocol",
            "quic",
            "--ha-connections",
            &c.connections.to_string(),
            "run",
        ])
        .env("TUNNEL_TOKEN", &c.token)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
        group.push(Service::new("Argo", cf));
    }
    group
}

fn shutdown(group: &mut [Service]) {
    for s in group.iter() {
        let _ = s.signal(Signal::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    for s in group {
        if let Some(p) = &mut s.child {
            while Instant::now() < deadline && matches!(p.try_wait(), Ok(None)) {
                thread::sleep(Duration::from_millis(50))
            }
            if !matches!(p.try_wait(), Ok(Some(_))) {
                let _ = p.kill();
                let _ = p.wait();
            }
        }
    }
}

pub fn run(c: &Config) -> Result<()> {
    let stop = Arc::new(AtomicBool::new(false));
    for sig in [SIGTERM, SIGINT] {
        flag::register(sig, stop.clone())?;
    }
    let mut group = services(c);
    let sing_index = group.len();
    if c.hy2.is_some() {
        let mut sing = command(&c.data.join("sb"));
        sing.args(["run", "-c"]).arg(c.data.join("sing-box.json"));
        group.push(Service::new("sing-box", sing));
    }
    let mut generation = None;
    // Allow Ferron to export its cached certificate before checking the previous files.
    let mut next_check = Instant::now() + Duration::from_secs(1);
    let mut next_log = next_check;
    while !stop.load(Ordering::Relaxed) {
        for (i, svc) in group.iter_mut().enumerate() {
            if i == sing_index && generation.is_none() {
                continue;
            }
            if let Err(e) = svc.poll() {
                eprintln!("[{}] {e:#}", svc.label);
            }
        }
        if c.hy2.is_some() && Instant::now() >= next_check {
            let first = generation.is_none();
            let result = refresh(c, &group[sing_index], &mut generation);
            let ready = matches!(result, Ok(true));
            if !ready && Instant::now() >= next_log {
                match result {
                    Err(e) => eprintln!("[证书] {e:#}，稍后重试"),
                    _ => eprintln!("[证书] 等待 Ferron 为 {} 签发证书", c.domain),
                }
                next_log = Instant::now() + Duration::from_secs(60);
            }
            next_check = Instant::now() + Duration::from_secs(if ready && !first { 60 } else { 5 });
        }
        thread::sleep(Duration::from_millis(250));
    }
    shutdown(&mut group);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn config(root: &Path) -> Config {
        let vars = [
            ("HY2_PORT", "443"),
            ("CERT_DOMAIN", "hy2.example.com"),
            ("CF_API_TOKEN", "dns-secret"),
            ("ARGO_AUTH", "tunnel-secret"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .into();
        Config::parse(root, &vars, "test").unwrap()
    }
    #[test]
    fn tokens_are_restricted_to_their_services() {
        let c = config(Path::new("/app"));
        let group = services(&c);
        assert_eq!(group.len(), 4);
        for svc in group {
            let vars: std::collections::HashMap<_, _> = svc
                .cmd
                .get_envs()
                .map(|(k, v)| (k.to_str().unwrap(), v.and_then(|s| s.to_str())))
                .collect();
            assert_eq!(
                vars["CF_API_TOKEN"],
                (svc.label == "Ferron HTTPS").then_some("dns-secret")
            );
            assert_eq!(
                vars["TUNNEL_TOKEN"],
                (svc.label == "Argo").then_some("tunnel-secret")
            );
            for key in ["ARGO_AUTH", "HY2_PASSWORD", "UUID", "XHTTP_PATH"] {
                assert_eq!(vars[key], None);
            }
            assert!(
                svc.cmd
                    .get_args()
                    .all(|s| !s.to_string_lossy().contains("-secret"))
            );
        }
    }
    #[test]
    fn certificate_validation_and_rollback() -> Result<()> {
        crate::init_tls()?;
        let dir = tempfile::tempdir()?;
        let c = config(dir.path());
        let tls = c.data.join("ferron-tls");
        private_dir(&tls)?;
        let key = tls.join("hy2.example.com.key");
        let cert = tls.join("hy2.example.com.crt");
        let live = c.data.join("hy2-tls");
        let sb = c.data.join("sb");
        let svc = Service::new("sing-box", command(&sb));
        let mut generation = None;
        assert!(!refresh(&c, &svc, &mut generation)?);
        let generate = || -> Result<()> {
            let status = Command::new("openssl")
                .args([
                    "req",
                    "-x509",
                    "-newkey",
                    "ec",
                    "-pkeyopt",
                    "ec_paramgen_curve:prime256v1",
                    "-nodes",
                    "-days",
                    "1",
                    "-subj",
                    "/CN=hy2.example.com",
                    "-addext",
                    "subjectAltName=DNS:hy2.example.com",
                    "-keyout",
                ])
                .arg(&key)
                .arg("-out")
                .arg(&cert)
                .stderr(Stdio::null())
                .status()?;
            ensure!(status.success(), "openssl failed");
            Ok(())
        };
        generate()?;
        let first = fs::read(&cert)?;
        assert!(validate_pair("other.example.com", &first, &fs::read(&key)?).is_err());
        let checker = |code| -> Result<()> {
            write(&sb, format!("#!/bin/sh\nexit {code}\n"))?;
            fs::set_permissions(&sb, fs::Permissions::from_mode(0o700))?;
            Ok(())
        };
        checker(0)?;
        assert!(refresh(&c, &svc, &mut generation)?);
        let old = fs::read_link(&live)?;
        assert!(refresh(&c, &svc, &mut generation)?);
        assert_eq!(fs::read_link(&live)?, old);
        generate()?;
        assert!(validate_pair(&c.domain, &first, &fs::read(&key)?).is_err());
        checker(1)?;
        assert!(refresh(&c, &svc, &mut generation).is_err());
        assert_eq!(fs::read_link(&live)?, old);
        assert_eq!(fs::read(live.join("fullchain.pem"))?, first);
        checker(0)?;
        assert!(refresh(&c, &svc, &mut generation)?);
        assert_ne!(fs::read_link(&live)?, old);
        assert_eq!(fs::read(live.join("fullchain.pem"))?, fs::read(&cert)?);
        assert_eq!(
            fs::metadata(live.join("privkey.pem"))?.permissions().mode() & 0o777,
            0o600
        );
        Ok(())
    }
    #[test]
    fn child_restart_and_shutdown() -> Result<()> {
        let mut cmd = command(Path::new("/bin/sleep"));
        cmd.arg("30");
        let mut s = Service::new("test", cmd);
        s.poll()?;
        let first = s.child.as_ref().unwrap().id();
        s.signal(Signal::SIGTERM)?;
        s.child.as_mut().unwrap().wait()?;
        s.poll()?;
        assert!(s.child.is_none() && s.next > Instant::now());
        s.next = Instant::now();
        s.poll()?;
        assert_ne!(s.child.as_ref().unwrap().id(), first);
        shutdown(std::slice::from_mut(&mut s));
        assert!(s.child.as_mut().unwrap().try_wait()?.is_some());
        Ok(())
    }
}
