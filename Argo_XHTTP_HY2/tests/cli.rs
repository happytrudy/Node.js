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
