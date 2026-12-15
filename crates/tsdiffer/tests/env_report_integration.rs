//! CLI stream contract tests for `tsdiff env-report`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use tempfile::TempDir;

fn fixture_repo(dir: &Path) -> PathBuf {
  let repo = dir.join("repo");
  let pkg = repo.join("packages/foo");
  fs::create_dir_all(pkg.join("dist")).unwrap();
  fs::write(
    repo.join("package.json"),
    r#"{"private": true, "workspaces": ["packages/*"]}"#,
  )
  .unwrap();
  fs::write(
    pkg.join("package.json"),
    r#"{"name": "@fix/foo", "version": "1.0.0", "types": "dist/index.d.ts"}"#,
  )
  .unwrap();
  fs::write(
    pkg.join("dist/index.d.ts"),
    "export declare const foo: number;\n",
  )
  .unwrap();
  repo
}

#[test]
fn env_report_writes_pure_json_to_stdout_and_summary_to_stderr() {
  let dir = TempDir::new().unwrap();
  let repo = fixture_repo(dir.path());

  let output = Command::new(env!("CARGO_BIN_EXE_tsdiff"))
    .arg("env-report")
    .arg("--repo-root")
    .arg(&repo)
    .output()
    .unwrap();

  let stdout = String::from_utf8(output.stdout).unwrap();
  let stderr = String::from_utf8(output.stderr).unwrap();
  assert!(output.status.success(), "stderr: {stderr}");

  let report: Value = serde_json::from_str(&stdout)
    .unwrap_or_else(|err| panic!("stdout must be valid JSON ({err}):\n{stdout}"));
  assert_eq!(report["summary"]["total_packages"], 1);
  assert_eq!(report["summary"]["packages_with_types_on_disk"], 1);
  assert_eq!(report["packages"][0]["name"], "@fix/foo");
  assert!(
    stderr.contains("===== env-report ====="),
    "summary should go to stderr, got:\n{stderr}"
  );
}

#[test]
fn env_report_with_output_file_keeps_stdout_empty() {
  let dir = TempDir::new().unwrap();
  let repo = fixture_repo(dir.path());
  let out_file = dir.path().join("reports/env.json");

  let output = Command::new(env!("CARGO_BIN_EXE_tsdiff"))
    .arg("env-report")
    .arg("--repo-root")
    .arg(&repo)
    .arg("--output")
    .arg(&out_file)
    .output()
    .unwrap();

  let stdout = String::from_utf8(output.stdout).unwrap();
  let stderr = String::from_utf8(output.stderr).unwrap();
  assert!(output.status.success(), "stderr: {stderr}");
  assert!(
    stdout.is_empty(),
    "stdout must be empty when --output is given, got:\n{stdout}"
  );
  assert!(
    stderr.contains("env-report written to"),
    "expected confirmation on stderr, got:\n{stderr}"
  );

  let written: Value = serde_json::from_str(&fs::read_to_string(&out_file).unwrap()).unwrap();
  assert_eq!(written["packages"][0]["name"], "@fix/foo");
}
