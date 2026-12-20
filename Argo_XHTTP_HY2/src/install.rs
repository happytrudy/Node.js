use crate::{command, config::Config, run_checked};
use anyhow::{Context, Result, bail, ensure};
use flate2::read::GzDecoder;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Permissions},
    io::{Read, Seek, SeekFrom, Write},
    net::IpAddr,
    os::unix::fs::PermissionsExt,
    path::Path,
    time::Duration,
};

const LIMIT: u64 = 100 * 1024 * 1024;
const ARM: bool = cfg!(target_arch = "aarch64");
const CPU: &str = if ARM { "arm64" } else { "amd64" };
const XRAY: &str = "XTLS/Xray-core";
const SING: &str = "SagerNet/sing-box";
const TUNNEL: &str = "cloudflare/cloudflared";

fn get(url: &str, timeout: u64) -> Result<ureq::Body> {
    let agent = ureq::Agent::config_builder()
        .https_only(true)
        .user_agent("Argo_XHTTP_HY2")
        .timeout_global(Some(Duration::from_secs(timeout)))
        .timeout_connect(Some(Duration::from_secs(10)))
        .max_redirects(8)
        .build()
        .new_agent();
    let response = agent.get(url).call()?;
    ensure!(response.status() == 200, "HTTP {}", response.status());
    Ok(response.into_body())
}
pub fn public_ip() -> Option<String> {
    ["https://api.ipify.org", "https://ipv4.icanhazip.com"]
        .iter()
        .find_map(|url| {
            get(url, 4)
                .ok()?
                .into_with_config()
                .limit(256)
                .read_to_string()
                .ok()?
                .trim()
                .parse::<IpAddr>()
                .ok()
                .map(|ip| ip.to_string())
        })
}

struct Asset {
    url: String,
    hash: String,
    version: String,
    member: String,
}
fn ferron(arm: bool) -> Asset {
    let (cpu, hash) = if arm {
        (
            "aarch64",
            "7c8098452f0dda19615e1b3a9de84e2c25e2ec5508663463937329a25ff751da",
        )
    } else {
        (
            "x86_64",
            "22e766aaa445708b4a8c0853938c769dc984e97b67575fecacc24a716033ecc2",
        )
    };
    Asset {
        url: format!(
            "https://github.com/ferronweb/ferron/releases/download/2.8.1/ferron-2.8.1-{cpu}-unknown-linux-musl.zip"
        ),
        hash: hash.into(),
        version: "2.8.1".into(),
        member: "ferron".into(),
    }
}
fn release(repo: &str, meta: &Value, arm: bool) -> Result<Asset> {
    let cpu = if arm { "arm64" } else { "amd64" };
    let tag = meta["tag_name"].as_str().context("缺少版本号")?;
    let version = tag.strip_prefix('v').unwrap_or(tag);
    ensure!(
        meta["draft"] == false
            && meta["prerelease"] == false
            && version.split('.').count() == 3
            && version
                .split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())),
        "正式版信息无效"
    );
    let (file, member) = match repo {
        XRAY => (
            if arm {
                "Xray-linux-arm64-v8a.zip"
            } else {
                "Xray-linux-64.zip"
            }
            .to_owned(),
            "xray".into(),
        ),
        SING => {
            let folder = format!("sing-box-{version}-linux-{cpu}-musl");
            (format!("{folder}.tar.gz"), format!("{folder}/sing-box"))
        }
        TUNNEL => (format!("cloudflared-linux-{cpu}"), String::new()),
        _ => bail!("不支持的项目"),
    };
    let item = meta["assets"]
        .as_array()
        .context("缺少发布文件")?
        .iter()
        .find(|i| i["name"] == file)
        .with_context(|| format!("找不到 {file}"))?;
    let url = format!("https://github.com/{repo}/releases/download/{tag}/{file}");
    ensure!(item["browser_download_url"] == url, "下载地址不符");
    let hash = item["digest"]
        .as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .context("缺少 SHA-256")?;
    ensure!(
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        "无效 SHA-256"
    );
    Ok(Asset {
        url,
        version: version.to_string(),
        member,
        hash: hash.to_lowercase(),
    })
}
fn latest(repo: &str) -> Result<Asset> {
    let bytes = get(
        &format!("https://api.github.com/repos/{repo}/releases/latest"),
        20,
    )?
    .into_with_config()
    .limit(5 * 1024 * 1024)
    .read_to_vec()?;
    release(repo, &serde_json::from_slice(&bytes)?, ARM)
}

// 下载和解压分别限制 100 MiB，只复制目标文件，不使用归档中的路径创建文件。
fn copy_limited(
    mut input: impl Read,
    out: &mut File,
    expected: Option<u64>,
    digest: Option<&str>,
) -> Result<()> {
    ensure!(expected.unwrap_or(0) <= LIMIT, "文件超过 100 MiB");
    let mut size = 0;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 32768];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        ensure!(
            size <= LIMIT && expected.is_none_or(|v| size <= v),
            "文件过大或长度不符"
        );
        if digest.is_some() {
            hash.update(&buf[..n]);
        }
        out.write_all(&buf[..n])?;
    }
    ensure!(size > 0 && expected.is_none_or(|v| size == v), "文件不完整");
    if let Some(d) = digest {
        ensure!(hex::encode(hash.finalize()) == d, "SHA-256 校验失败");
    }
    Ok(())
}
fn unpack(mut file: File, member: &str, out: &mut File) -> Result<()> {
    file.rewind()?;
    if member.ends_with("/sing-box") {
        let mut archive = tar::Archive::new(GzDecoder::new(file.take(LIMIT)));
        for entry in archive.entries()? {
            let entry = entry?;
            if entry.path()?.as_ref() == Path::new(member) && entry.header().entry_type().is_file()
            {
                let size = entry.size();
                return copy_limited(entry, out, Some(size), None);
            }
        }
        bail!("归档没有 {member}")
    } else {
        let mut zip = zip::ZipArchive::new(file)?;
        let entry = zip.by_name(member)?;
        let size = entry.size();
        copy_limited(entry, out, Some(size), None)
    }
}

fn read_at(file: &mut File, offset: u64, buf: &mut [u8]) -> Result<()> {
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(buf)?;
    Ok(())
}
// 只读取必要的 ELF 标头，静态 PIE 允许重定位表，但不能依赖外部动态库。
fn runtime(path: &Path, arm: bool) -> Result<()> {
    let mut f = File::open(path)?;
    let mut h = [0u8; 64];
    read_at(&mut f, 0, &mut h)?;
    let short = |i: usize| u16::from_le_bytes([h[i], h[i + 1]]);
    let wide = |a: &[u8]| u64::from_le_bytes(a.try_into().unwrap());
    let count = short(56);
    let offset = wide(&h[32..40]);
    ensure!(
        &h[..6] == b"\x7fELF\x02\x01"
            && matches!(short(16), 2 | 3)
            && short(18) == if arm { 183 } else { 62 }
            && short(54) == 56
            && (1..=1024).contains(&count)
            && offset < LIMIT,
        "无效 ELF 或 CPU 架构不符"
    );
    let mut loader = false;
    let mut needed = false;
    for i in 0..count {
        let mut ph = [0; 56];
        read_at(&mut f, offset + 56 * u64::from(i), &mut ph)?;
        let start = wide(&ph[8..16]);
        let size = wide(&ph[32..40]);
        match u32::from_le_bytes(ph[..4].try_into().unwrap()) {
            3 => {
                let expected = if arm {
                    "/lib/ld-musl-aarch64.so.1"
                } else {
                    "/lib/ld-musl-x86_64.so.1"
                };
                ensure!(
                    !loader && size == expected.len() as u64 + 1,
                    "要求静态程序或 musl"
                );
                let mut buf = vec![0; size as usize];
                read_at(&mut f, start, &mut buf)?;
                ensure!(
                    buf == format!("{expected}\0").as_bytes() && Path::new(expected).exists(),
                    "需要 {expected}，请安装 musl 运行库"
                );
                loader = true;
            }
            2 => {
                ensure!(size > 0 && size <= 65536 && size % 16 == 0, "无效动态段");
                let mut buf = vec![0; size as usize];
                read_at(&mut f, start, &mut buf)?;
                let mut end = false;
                for entry in buf.as_chunks::<16>().0 {
                    match wide(&entry[..8]) {
                        0 => {
                            end = true;
                            break;
                        }
                        1 => needed = true,
                        _ => {}
                    }
                }
                ensure!(end, "动态段不完整");
            }
            _ => {}
        }
    }
    ensure!(loader || !needed, "缺少动态加载器");
    Ok(())
}
fn version(path: &Path, name: &str) -> Result<String> {
    runtime(path, ARM)?;
    fs::set_permissions(path, Permissions::from_mode(0o700))?;
    let (flag, prefix) = match name {
        "fr" => ("--version", "Ferron "),
        "cf" => ("--version", "cloudflared version "),
        "sb" => ("version", "sing-box version "),
        _ => ("version", "Xray "),
    };
    let text = run_checked(command(path).arg(flag), 10, true)?;
    Ok(text
        .lines()
        .find_map(|s| s.strip_prefix(prefix))
        .and_then(|s| s.split_whitespace().next())
        .context("无法识别程序版本")?
        .to_string())
}
fn install(path: &Path, name: &str, asset: Asset) -> Result<()> {
    eprintln!("[下载] {name} {}", asset.version);
    let dir = path.parent().unwrap();
    let tmp = tempfile::tempdir_in(dir)?;
    let candidate = tmp.path().join(name);
    let mut output = File::create_new(&candidate)?;
    let body = get(&asset.url, 600)?;
    let size = body.content_length();
    if asset.member.is_empty() {
        copy_limited(body.into_reader(), &mut output, size, Some(&asset.hash))?;
    } else {
        let mut file = tempfile::tempfile_in(dir)?;
        copy_limited(body.into_reader(), &mut file, size, Some(&asset.hash))?;
        unpack(file, &asset.member, &mut output)?;
    }
    output.sync_all()?;
    drop(output);
    ensure!(
        version(&candidate, name)? == asset.version,
        "{name} 版本校验失败"
    );
    fs::rename(candidate, path)?;
    Ok(())
}
fn retryable(error: &anyhow::Error) -> bool {
    use std::io::ErrorKind;
    use ureq::Error;
    matches!(
        error.downcast_ref::<Error>(),
        Some(
            Error::Timeout(_)
                | Error::Io(_)
                | Error::ConnectionFailed
                | Error::HostNotFound
                | Error::BodyStalled
                | Error::StatusCode(500..=599)
        )
    ) || error.downcast_ref::<std::io::Error>().is_some_and(|e| {
        matches!(
            e.kind(),
            ErrorKind::TimedOut
                | ErrorKind::UnexpectedEof
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
        )
    })
}

pub fn prepare(c: &Config, offline: bool) -> Result<()> {
    for (name, old, repo, enabled) in [
        ("xy", "xray", XRAY, c.http.is_some()),
        ("sb", "sing-box", SING, c.hy2.is_some()),
        ("cf", "cloudflared", TUNNEL, c.http.is_some()),
        ("fr", "ferron", "", true),
    ] {
        if !enabled {
            continue;
        }
        let path = c.data.join(name);
        let old = c.data.join(old);
        if !path.exists() && old.is_file() {
            fs::rename(old, &path)?
        }
        let local = if path.exists() {
            match version(&path, name) {
                Ok(v) if name != "fr" || v == "2.8.1" => Some(v),
                Ok(_) => None,
                Err(e) => {
                    eprintln!("[{name}] {e}");
                    None
                }
            }
        } else {
            None
        };
        if offline {
            ensure!(local.is_some(), "--offline 需要可用的 {}", path.display());
            continue;
        }
        if local.is_some() && matches!(name, "cf" | "fr") {
            continue;
        }
        let update = || -> Result<()> {
            let asset = if name == "fr" {
                ferron(ARM)
            } else {
                latest(repo)?
            };
            if local.as_ref() != Some(&asset.version) {
                install(&path, name, asset)?
            }
            Ok(())
        };
        let result = update().or_else(|e| {
            if local.is_some() || !retryable(&e) {
                return Err(e);
            }
            eprintln!("[{name}] 下载中断，2 秒后重试一次");
            std::thread::sleep(Duration::from_secs(2));
            update()
        });
        if let Err(e) = result {
            if let Some(v) = local {
                eprintln!("[{name}] 更新失败，继续使用本地 {v}，{e:#}")
            } else {
                return Err(e).with_context(|| format!("无法安装 {name} ({CPU})"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use serde_json::json;

    fn metadata(repo: &str, file: &str) -> Value {
        json!({"tag_name":"v1.2.3","draft":false,"prerelease":false,
            "assets":[{"name":file,"browser_download_url":format!("https://github.com/{repo}/releases/download/v1.2.3/{file}"),
            "digest":format!("sha256:{}","AB".repeat(32))}]})
    }
    #[test]
    fn retry_only_transient_errors() {
        assert!(retryable(&ureq::Error::StatusCode(503).into()));
        assert!(retryable(
            &std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into()
        ));
        assert!(!retryable(&ureq::Error::StatusCode(404).into()));
        assert!(!retryable(&anyhow::anyhow!("SHA-256 校验失败")));
    }
    #[test]
    fn official_downloads() {
        for (arm, cpu, xray) in [
            (false, "amd64", "Xray-linux-64.zip"),
            (true, "arm64", "Xray-linux-arm64-v8a.zip"),
        ] {
            let f = ferron(arm);
            assert!(f.url.ends_with(if arm {
                "aarch64-unknown-linux-musl.zip"
            } else {
                "x86_64-unknown-linux-musl.zip"
            }));
            assert_eq!(hex::decode(f.hash).unwrap().len(), 32);
            let folder = format!("sing-box-1.2.3-linux-{cpu}-musl");
            for (repo, file, member) in [
                (XRAY, xray.to_owned(), "xray".to_owned()),
                (
                    SING,
                    format!("{folder}.tar.gz"),
                    format!("{folder}/sing-box"),
                ),
                (TUNNEL, format!("cloudflared-linux-{cpu}"), String::new()),
            ] {
                let m = metadata(repo, &file);
                let asset = release(repo, &m, arm).unwrap();
                assert_eq!(asset.hash, "ab".repeat(32));
                assert_eq!(asset.member, member);
                assert!(release(repo, &m, !arm).is_err());
            }
        }
    }
    #[test]
    fn reject_untrusted_metadata() {
        for (field, val) in [
            ("/prerelease", json!(true)),
            ("/draft", json!(true)),
            ("/tag_name", json!("../")),
            ("/assets/0/digest", json!("sha256:00")),
            (
                "/assets/0/browser_download_url",
                json!("https://example.com"),
            ),
        ] {
            let mut m = metadata(XRAY, "Xray-linux-64.zip");
            *m.pointer_mut(field).unwrap() = val;
            assert!(release(XRAY, &m, false).is_err());
        }
    }
    #[test]
    fn verify_stream() {
        let data = b"program";
        let digest = hex::encode(Sha256::digest(data));
        let check = |len, hash: &str| {
            copy_limited(
                &data[..],
                &mut tempfile::tempfile().unwrap(),
                len,
                Some(hash),
            )
        };
        check(None, &digest).unwrap();
        check(Some(7), &digest).unwrap();
        for size in [6, 8, LIMIT + 1] {
            assert!(check(Some(size), &digest).is_err());
        }
        assert!(check(None, "invalid").is_err());
    }
    #[test]
    fn only_exact_archive_member() {
        let extract = |input: &[u8], member: &str| -> Result<Vec<u8>> {
            let mut f = tempfile::tempfile()?;
            f.write_all(input)?;
            let mut out = tempfile::tempfile()?;
            unpack(f, member, &mut out)?;
            out.rewind()?;
            let mut bytes = vec![];
            out.read_to_end(&mut bytes)?;
            Ok(bytes)
        };
        let zip=STANDARD.decode(concat!(
            "UEsDBBQAAAAAAM00k12fm+xuBwAAAAcAAAAJAAAAUkVBRE1FLm1kZXhhbXBsZVBLAwQUAAAACADNNJNdhHftkgkAAAAHAAAABAAAAHhyYXkrKMpPL0rMBQBQSwEC",
            "FAMUAAAAAADNNJNdn5vsbgcAAAAHAAAACQAAAAAAAAAAAAAAgAEAAAAAUkVBRE1FLm1kUEsBAhQDFAAAAAgAzTSTXYR37ZIJAAAABwAAAAQAAAAAAAAAAAAAAIAB",
            "LgAAAHhyYXlQSwUGAAAAAAIAAgBpAAAAWQAAAAAA")).unwrap();
        let tar=STANDARD.decode("H4sIAGImJmsC/+3NMQrCQBQE0D2KFxBXDcl5IkhIoQm7K3h8P1ZiryC+18wwzbRzbbs6X6ftabmnz8ih77pnhvcMw0uPfZ+PwyFtcvqCW21jifv0n9ayTGW8JAAAAAAAAAAAAH7LA10Qt10AKAAA").unwrap();
        for (data, name) in [(&zip, "xray"), (&tar, "test/sing-box")] {
            assert_eq!(extract(data, name).unwrap(), b"program");
            assert!(extract(data, &format!("wrong/{name}")).is_err());
            assert!(extract(&data[..25], name).is_err());
        }
    }
    #[test]
    fn validate_elf() {
        let f = tempfile::NamedTempFile::new().unwrap();
        let mut raw = [0u8; 152];
        raw[..6].copy_from_slice(b"\x7fELF\x02\x01");
        for (index, n) in [(16, 3), (18, 62), (32, 64), (54, 56), (56, 1), (64, 1)] {
            raw[index] = n
        }
        fs::write(f.path(), raw).unwrap();
        runtime(f.path(), false).unwrap();
        assert!(runtime(f.path(), true).is_err());
        raw[64] = 2;
        raw[72] = 120;
        raw[96] = 32;
        raw[120] = 7;
        fs::write(f.path(), raw).unwrap();
        runtime(f.path(), false).unwrap();
        raw[120] = 1;
        fs::write(f.path(), raw).unwrap();
        assert!(runtime(f.path(), false).is_err());
        raw[64] = 3;
        fs::write(f.path(), raw).unwrap();
        assert!(runtime(f.path(), false).is_err());
        fs::write(f.path(), &raw[..75]).unwrap();
        assert!(runtime(f.path(), false).is_err());
    }
}
