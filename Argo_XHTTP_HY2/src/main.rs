mod config;
mod install;
mod setup;
mod supervisor;
use anyhow::{Context, Result, bail, ensure};
use config::Config;
use std::{
    collections::HashMap,
    env,
    fs::{self, File, Permissions},
    io::{self, Read, Seek, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use supervisor::Mode;
use tempfile::NamedTempFile;

fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    ensure!(
        path.symlink_metadata()?.is_dir(),
        "{} 需要真实目录",
        path.display()
    );
    fs::set_permissions(path, Permissions::from_mode(0o700))?;
    Ok(())
}
fn write(path: &Path, bytes: impl AsRef<[u8]>) -> Result<()> {
    let mut file = NamedTempFile::new_in(path.parent().unwrap())?;
    file.write_all(bytes.as_ref())?;
    file.persist(path)?;
    Ok(())
}
fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    for key in [
        "CF_API_TOKEN",
        "ARGO_AUTH",
        "HY2_PASSWORD",
        "UUID",
        "CADDY_CF_API_TOKEN",
        "TUNNEL_TOKEN",
        "XHTTP_PATH",
    ] {
        cmd.env_remove(key);
    }
    cmd.stdin(Stdio::null());
    cmd
}
fn run_checked(cmd: &mut Command, seconds: u64, capture: bool) -> Result<String> {
    let mut output = if capture {
        let f = tempfile::tempfile()?;
        cmd.stdout(f.try_clone()?);
        Some(f)
    } else {
        None
    };
    let mut child = cmd
        .spawn()
        .with_context(|| format!("不能启动 {:?}", cmd.get_program()))?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            ensure!(
                status.success(),
                "{:?} 检查失败 ({status})",
                cmd.get_program()
            );
            break;
        }
        if start.elapsed() >= Duration::from_secs(seconds) {
            let _ = child.kill();
            child.wait()?;
            bail!("{:?} 检查超时", cmd.get_program())
        }
        thread::sleep(Duration::from_millis(20));
    }
    let mut text = String::new();
    if let Some(ref mut f) = output {
        f.rewind()?;
        f.take(65536).read_to_string(&mut text)?;
    }
    Ok(text)
}
fn checked_json(c: &Config, name: &str, file: &str, json: serde_json::Value) -> Result<()> {
    let mut tmp = tempfile::Builder::new()
        .suffix(".json")
        .tempfile_in(&c.data)?;
    serde_json::to_writer_pretty(tmp.as_file_mut(), &json)?;
    let mut cmd = command(&c.data.join(name));
    if name == "xy" {
        cmd.args(["run", "-test", "-c"]);
    } else {
        cmd.args(["check", "-c"]);
    }
    run_checked(cmd.arg(tmp.path()), 30, false)?;
    tmp.persist(c.data.join(file))?;
    Ok(())
}

fn main() -> Result<()> {
    let mut offline = false;
    let mut check = false;
    let mut setup_test = false;
    let mut run_only = false;
    for arg in env::args().skip(1) {
        match arg.as_str() {
            "--setup-test" => setup_test = true,
            "--run-only" => run_only = true,
            "--offline" => offline = true,
            "--check" => check = true,
            "--version" => {
                println!("launcher {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--help" => {
                println!(
                    "launcher [--offline] [--check] | --setup-test [--offline] | --run-only\n--setup-test  从标准输入读取安装配置并试运行\n--run-only    仅守护已安装的服务\n--offline  只复用本地程序，跳过更新与公网 IP 查询\n--check    仅检查环境变量和配置，不写文件、不启动服务"
                );
                return Ok(());
            }
            _ => bail!("未知参数，请使用 --help"),
        }
    }
    let root = env::current_exe()?
        .parent()
        .context("无法确定程序目录")?
        .to_owned();
    env::set_current_dir(&root)?;
    ensure!(
        !(run_only && (setup_test || offline || check) || setup_test && check),
        "启动模式冲突"
    );
    let state = root.join(".tmp/launcher.json");
    let mut vars: HashMap<String, String> = if setup_test {
        serde_json::from_reader(io::stdin().lock().take(1 << 20)).context("安装配置无效")?
    } else if run_only {
        serde_json::from_reader(File::open(&state).context("请先运行 node index.js")?)?
    } else {
        env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect()
    };
    let host = nix::unistd::gethostname()?;
    let mut c = Config::parse(
        &root,
        &vars,
        host.to_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("fixed-seed"),
    )?;
    for (enabled, key) in [
        (c.hy2.is_some(), "HY2_PASSWORD"),
        (c.http.is_some(), "UUID"),
    ] {
        if enabled && vars.get(key).is_none_or(|s| s.trim().is_empty()) {
            eprintln!("[安全提示] {key} 正按主机名派生，建议设置独立随机值后更新订阅");
        }
    }

    if let Some(p) = c.https {
        eprintln!(
            "[Ferron] HTTPS https://{}:{p}，HTTP/1.1、HTTP/2 TCP",
            c.domain
        )
    }
    if let Some(p) = c.http {
        eprintln!(
            "[Argo] 全路径回源 http://127.0.0.1:{p}，关闭 HTTP2 Origin，清空回源 SNI 和 Host 覆盖"
        );
        if c.argo.is_empty() {
            eprintln!("[订阅] ARGO_DOMAIN 留空，跳过 XHTTP 链接");
        }
    }
    if check {
        eprintln!("配置检查通过");
        return Ok(());
    }
    private_dir(&c.data)?;
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(c.data.join("launcher.lock"))?;
    lock.try_lock()
        .context("无法锁定运行目录，可能已有启动器在运行")?;
    if c.https.is_some() {
        private_dir(&c.data.join("ferron-tls"))?;
    }
    init_tls()?;
    if run_only {
        setup::verify_files(&c)?;
        drop(vars);
        return supervisor::run(&c, Mode::Installed);
    }
    install::prepare(&c, offline)?;
    if c.hy2.is_some() && c.address.is_empty() {
        c.address =
            if offline { None } else { install::public_ip() }.unwrap_or_else(|| c.domain.clone());
    }
    if setup_test {
        // 固定首次生成的凭据，系统主机名变化时继续使用安装时的配置。
        vars.insert("UUID".into(), c.uuid.clone());
        vars.insert("HY2_PASSWORD".into(), c.password.clone());
        vars.insert("SERVER_IP".into(), c.address.clone());
        return setup::test(&c, &state, &vars);
    }
    drop(vars);
    configure(&c)?;
    supervisor::run(&c, Mode::Standalone)
}

fn configure(c: &Config) -> Result<()> {
    if c.http.is_some() {
        checked_json(c, "xy", "xray.json", c.xray_json())?;
    }
    if c.hy2.is_some() {
        checked_json(c, "sb", "hy2-client.json", c.client_json())?;
    } else {
        remove(&c.data.join("hy2-client.json"))?;
    }
    write(&c.data.join("ferron.kdl"), c.ferron())?;
    let sub = c.data.parent().unwrap().join("sub.txt");
    if let Some(body) = c.subscription() {
        write(&sub, body)?;
        eprintln!("[订阅] 已写入 {}", sub.display());
    } else {
        remove(&sub)?;
    }
    Ok(())
}

// Keep the same lightweight provider for the two statically linked musl targets.
#[expect(
    deprecated,
    reason = "ring supports our static musl cross-build without a target C sysroot"
)]
fn init_tls() -> Result<()> {
    rustls::crypto::ring::default_provider()
        .install_default()
        .map_err(|_| anyhow::anyhow!("无法初始化 TLS"))
}
