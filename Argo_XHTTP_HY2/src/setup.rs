use crate::{Config, configure, remove, supervisor, write};
use anyhow::{Context, Result, ensure};
use std::{collections::HashMap, fs, io::ErrorKind, path::Path};

pub fn verify_files(c: &Config) -> Result<()> {
    for (enabled, names) in [
        (true, &["fr", "ferron.kdl"][..]),
        (c.http.is_some(), &["cf", "xy", "xray.json"][..]),
        (c.hy2.is_some(), &["sb", "sing-box.json"][..]),
    ] {
        if enabled {
            for name in names {
                ensure!(
                    c.data.join(name).is_file(),
                    "缺少 {name}，请重新运行 node index.js"
                );
            }
        }
    }
    Ok(())
}

pub fn test(c: &Config, state: &Path, vars: &HashMap<String, String>) -> Result<()> {
    ensure!(c.site.is_dir(), "网站目录不存在 {}", c.site.display());
    // 在持有 launcher.lock 期间备份配置。试运行失败时保留上一次的服务配置。
    let mut saved = Vec::new();
    for name in [
        "ferron.kdl",
        "xray.json",
        "sing-box.json",
        "hy2-client.json",
        "../sub.txt",
    ] {
        let path = c.data.join(name);
        let contents = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(err) if err.kind() == ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        saved.push((path, contents));
    }
    let live = c.data.join("hy2-tls");
    let previous = match fs::read_link(&live) {
        Ok(target) => Some(target),
        Err(err) if err.kind() == ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let result: Result<()> = (|| {
        configure(c)?;
        eprintln!("[安装] 开始试运行，等待本机监听、证书和已启用的隧道");
        supervisor::run(c, supervisor::Mode::Trial)?;
        verify_files(c)?;
        write(state, serde_json::to_vec(vars)?)?;
        Ok(())
    })();
    if result.is_err() {
        for (path, contents) in saved {
            match contents {
                Some(data) => write(&path, data)?,
                None => remove(&path)?,
            }
        }
        if let Some(target) = previous {
            supervisor::switch(&live, &target)?;
        } else {
            remove(&live)?;
        }
    }
    result.context("试运行未完成")
}
