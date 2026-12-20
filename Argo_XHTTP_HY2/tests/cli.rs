use std::{fs, process::Command};

#[test]
fn check_is_read_only() {
    let root = tempfile::tempdir().unwrap();
    let exe = root.path().join("launcher");
    fs::copy(env!("CARGO_BIN_EXE_launcher"), &exe).unwrap();
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .env("ARGO_AUTH", "private-value")
        .arg("--check");
    let valid = cmd.output().unwrap();
    assert!(valid.status.success());
    assert!(!String::from_utf8_lossy(&valid.stderr).contains("private-value"));
    assert!(
        !cmd.env("XHTTP_PORT", "8080")
            .output()
            .unwrap()
            .status
            .success()
    );
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
}

#[test]
fn offline_requires_existing_binaries() {
    let root = tempfile::tempdir().unwrap();
    let exe = root.path().join("launcher");
    fs::copy(env!("CARGO_BIN_EXE_launcher"), &exe).unwrap();
    let result = Command::new(exe)
        .env_clear()
        .env("ARGO_AUTH", "test")
        .arg("--offline")
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains(".tmp/xy"));
    assert!(!root.path().join("sub.txt").exists());
}

#[test]
fn run_only_never_falls_back_to_install() {
    let root = tempfile::tempdir().unwrap();
    let exe = root.path().join("launcher");
    fs::copy(env!("CARGO_BIN_EXE_launcher"), &exe).unwrap();
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .env("ARGO_AUTH", "ignored")
        .arg("--run-only");
    let result = cmd.output().unwrap();
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("node index.js"));
    let data = root.path().join(".tmp");
    assert!(!data.exists());
    fs::create_dir(&data).unwrap();
    fs::write(data.join("launcher.json"), r#"{"ARGO_AUTH":"test"}"#).unwrap();
    let result = cmd.output().unwrap();
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("缺少 fr"));
    assert!(!data.join("ferron.kdl").exists());
    assert!(!root.path().join("sub.txt").exists());
}

#[test]
fn mutually_exclusive_modes() {
    for flag in ["--check", "--setup-test", "--offline"] {
        let result = Command::new(env!("CARGO_BIN_EXE_launcher"))
            .args(["--run-only", flag])
            .output()
            .unwrap();
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("模式冲突"));
    }
}
