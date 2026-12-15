use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

/// Removes `out`, refusing if it is or contains any of `roots`, cwd, or the user's home directory.
pub fn clear_output_dir(out: &Path, roots: &[&Path]) -> Result<()> {
  let home = home_dir_from(std::env::var_os("HOME"), std::env::var_os("USERPROFILE"));
  clear_output_dir_with_home(out, roots, home.as_deref())
}

fn home_dir_from(home: Option<OsString>, userprofile: Option<OsString>) -> Option<PathBuf> {
  home
    .filter(|v| !v.is_empty())
    .or_else(|| userprofile.filter(|v| !v.is_empty()))
    .map(PathBuf::from)
}

fn clear_output_dir_with_home(out: &Path, roots: &[&Path], home: Option<&Path>) -> Result<()> {
  if !out.exists() {
    return Ok(());
  }
  let cwd = std::env::current_dir().ok();
  let keep = roots.iter().copied().chain(cwd.as_deref()).chain(home);
  for path in keep {
    if is_or_contains(out, path) {
      bail!(
        "refusing to remove {}: it is or contains {}; choose another output dir",
        out.display(),
        path.display()
      );
    }
  }
  std::fs::remove_dir_all(out).context("removing existing output directory")
}

fn is_or_contains(dir: &Path, path: &Path) -> bool {
  let Ok(path) = path.canonicalize() else {
    return false;
  };
  path.ancestors().any(|ancestor| same_dir(dir, ancestor))
}

// Compare inodes to handle `..`, symlinks, and case-insensitive filesystems.
#[cfg(unix)]
fn same_dir(a: &Path, b: &Path) -> bool {
  use std::os::unix::fs::MetadataExt;
  match (std::fs::metadata(a), std::fs::metadata(b)) {
    (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
    _ => false,
  }
}

#[cfg(not(unix))]
fn same_dir(a: &Path, b: &Path) -> bool {
  matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn clears_an_output_dir_inside_the_repo() {
    let dir = tempfile::TempDir::new().unwrap();
    let repo = dir.path();
    std::fs::write(repo.join("package.json"), "{}").unwrap();
    let out = repo.join("dist/branch-api");
    std::fs::create_dir_all(out.join("old")).unwrap();

    clear_output_dir(&out, &[repo]).unwrap();

    assert!(!out.exists());
    assert!(repo.join("package.json").exists());
  }

  #[test]
  fn home_dir_falls_back_to_userprofile_when_home_is_absent_or_empty() {
    assert_eq!(
      home_dir_from(None, Some(OsString::from("C:\\Users\\alice"))),
      Some(PathBuf::from("C:\\Users\\alice"))
    );
    assert_eq!(
      home_dir_from(
        Some(OsString::from("")),
        Some(OsString::from("C:\\Users\\alice"))
      ),
      Some(PathBuf::from("C:\\Users\\alice"))
    );
    assert_eq!(
      home_dir_from(
        Some(OsString::from("/home/alice")),
        Some(OsString::from("C:\\Users\\alice"))
      ),
      Some(PathBuf::from("/home/alice"))
    );
  }

  #[test]
  fn refuses_to_remove_the_resolved_home_directory_or_its_parent() {
    let dir = tempfile::TempDir::new().unwrap();
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("keep.txt"), "important").unwrap();

    let err = clear_output_dir_with_home(&home, &[], Some(&home)).unwrap_err();
    assert!(format!("{err:#}").contains("refusing to remove"), "{err:#}");
    assert!(home.join("keep.txt").exists());

    let err = clear_output_dir_with_home(dir.path(), &[], Some(&home)).unwrap_err();
    assert!(format!("{err:#}").contains("refusing to remove"), "{err:#}");
    assert!(home.join("keep.txt").exists());
  }
}
