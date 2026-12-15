use std::collections::HashMap;
use std::time::Duration;

use anyhow::{Context, Result};
use futures::stream::{self, StreamExt};

#[derive(Debug, Clone)]
pub struct PublishedPackage {
  pub name: String,
  pub version: String,
}

const DEFAULT_REGISTRY: &str = "https://registry.npmjs.org";
const DEFAULT_INITIAL_DELAY: Duration = Duration::from_millis(1_000);

fn dist_tags_url(registry: &str, name: &str) -> String {
  // Use the compact dist-tags endpoint instead of full packument metadata.
  format!(
    "{}/-/package/{}/dist-tags",
    registry.trim_end_matches('/'),
    name.replace('/', "%2f")
  )
}

fn select_version(dist_tags: &HashMap<String, String>, tag: &str) -> Option<String> {
  let version = if let Some(v) = dist_tags.get(tag) {
    v.clone()
  } else if tag == "nightly" {
    dist_tags.get("latest")?.clone()
  } else {
    return None;
  };

  // Skip nightly-only packages that have never had a stable release.
  if tag == "latest" && version.contains("nightly") {
    return None;
  }

  Some(version)
}

async fn check_published(
  client: &reqwest::Client,
  name: &str,
  tag: &str,
) -> Result<Option<PublishedPackage>> {
  check_published_at(client, DEFAULT_REGISTRY, name, tag, DEFAULT_INITIAL_DELAY).await
}

async fn check_published_at(
  client: &reqwest::Client,
  registry: &str,
  name: &str,
  tag: &str,
  initial_delay: Duration,
) -> Result<Option<PublishedPackage>> {
  let url = dist_tags_url(registry, name);
  const MAX_ATTEMPTS: u32 = 3;
  let mut delay = initial_delay;

  let dist_tags: HashMap<String, String> = 'retry: {
    for attempt in 0..MAX_ATTEMPTS {
      let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await;

      let resp = match resp {
        Ok(r) => r,
        Err(e) => {
          if attempt + 1 < MAX_ATTEMPTS {
            eprintln!(
              "  warn: network error for {name} (attempt {}/{MAX_ATTEMPTS}), retrying: {e}",
              attempt + 1
            );
            tokio::time::sleep(delay).await;
            delay *= 2;
            continue;
          }
          return Err(e).context(format!("network request for {name}"));
        }
      };

      let status = resp.status();

      if status.as_u16() == 404 {
        return Ok(None);
      }

      if status.as_u16() == 429 || status.is_server_error() {
        if attempt + 1 < MAX_ATTEMPTS {
          eprintln!(
            "  warn: HTTP {} for {name} (attempt {}/{MAX_ATTEMPTS}), retrying",
            status.as_u16(),
            attempt + 1
          );
          tokio::time::sleep(delay).await;
          delay *= 2;
          continue;
        }
        return Err(anyhow::anyhow!(
          "HTTP {} from npm registry for {name}",
          status.as_u16()
        ));
      }

      if !status.is_success() {
        return Ok(None);
      }

      match resp.json::<HashMap<String, String>>().await {
        Ok(tags) => break 'retry tags,
        Err(e) => {
          if attempt + 1 < MAX_ATTEMPTS {
            eprintln!(
              "  warn: failed to parse npm response for {name} (attempt {}/{MAX_ATTEMPTS}), retrying: {e}",
              attempt + 1
            );
            tokio::time::sleep(delay).await;
            delay *= 2;
            continue;
          }
          return Err(e).context(format!("parsing npm response for {name}"));
        }
      }
    }
    return Ok(None);
  };

  let Some(version) = select_version(&dist_tags, tag) else {
    return Ok(None);
  };

  Ok(Some(PublishedPackage {
    name: name.to_string(),
    version,
  }))
}

pub async fn get_published_packages(
  names: Vec<String>,
  concurrency: usize,
  tag: &str,
) -> Result<Vec<PublishedPackage>> {
  let local_packages = names;
  let client = reqwest::Client::builder().user_agent("tsdiff").build()?;

  eprintln!(
    "Checking {} packages against npm registry (concurrency: {concurrency})...",
    local_packages.len()
  );

  let results: Vec<(String, Option<PublishedPackage>)> = stream::iter(local_packages)
    .map(|name| {
      let client = client.clone();
      let tag = tag.to_string();
      async move {
        let name_for_log = name.clone();
        let pkg = match check_published(&client, &name, &tag).await {
          Ok(pkg) => pkg,
          Err(e) => {
            eprintln!("  warn: failed to check {name}: {e}");
            None
          }
        };
        (name_for_log, pkg)
      }
    })
    .buffer_unordered(concurrency)
    .collect()
    .await;

  let mut published = Vec::new();
  let mut dropped = Vec::new();
  for (name, pkg) in results {
    match pkg {
      Some(p) => published.push(p),
      None => dropped.push(name),
    }
  }

  if !dropped.is_empty() {
    eprintln!(
      "  warn: {} package{} not published under tag `{tag}` — excluded from diff:",
      dropped.len(),
      if dropped.len() == 1 { "" } else { "s" }
    );
    for name in &dropped {
      eprintln!("    • {name}");
    }
    if tag != "latest" {
      eprintln!(
        "    (consider retrying with --tag latest if these packages only have stable releases)"
      );
    }
  }

  eprintln!("Found {} published packages", published.len());
  Ok(published)
}

#[cfg(test)]
mod tests {
  use std::sync::{Arc, Mutex};

  use tokio::io::{AsyncReadExt, AsyncWriteExt};
  use tokio::net::TcpListener;

  use super::*;

  fn tags(entries: &[(&str, &str)]) -> HashMap<String, String> {
    entries
      .iter()
      .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
      .collect()
  }

  async fn mock_registry(
    responses: Vec<(&'static str, &'static str)>,
  ) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen_paths = Arc::new(Mutex::new(Vec::new()));
    let paths = Arc::clone(&seen_paths);

    let server = tokio::spawn(async move {
      for (status, body) in responses {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]);
        if let Some(path) = req.lines().next().and_then(|l| l.split_whitespace().nth(1)) {
          paths.lock().unwrap().push(path.to_string());
        }
        let reply = format!(
          "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
          body.len()
        );
        socket.write_all(reply.as_bytes()).await.unwrap();
        let _ = socket.shutdown().await;
      }
    });

    (format!("http://{addr}"), seen_paths, server)
  }

  #[test]
  fn dist_tags_url_encodes_scoped_package_slash() {
    assert_eq!(
      dist_tags_url("https://registry.npmjs.org", "@scope/pkg"),
      "https://registry.npmjs.org/-/package/@scope%2fpkg/dist-tags"
    );
    assert_eq!(
      dist_tags_url("http://127.0.0.1:8080/", "plain"),
      "http://127.0.0.1:8080/-/package/plain/dist-tags"
    );
  }

  #[test]
  fn select_version_resolves_latest_nightly_and_custom_tags() {
    let both = tags(&[("latest", "1.2.3"), ("nightly", "2.0.0-nightly.1")]);
    assert_eq!(select_version(&both, "latest").as_deref(), Some("1.2.3"));
    assert_eq!(
      select_version(&both, "nightly").as_deref(),
      Some("2.0.0-nightly.1")
    );
    assert_eq!(select_version(&both, "next"), None);

    let nightly_only = tags(&[("latest", "2.0.0-nightly.1")]);
    assert_eq!(select_version(&nightly_only, "latest"), None);
    assert_eq!(
      select_version(&nightly_only, "nightly").as_deref(),
      Some("2.0.0-nightly.1")
    );

    let stable_only = tags(&[("latest", "3.7.0")]);
    assert_eq!(
      select_version(&stable_only, "nightly").as_deref(),
      Some("3.7.0")
    );
    assert_eq!(select_version(&tags(&[]), "latest"), None);
    assert_eq!(select_version(&tags(&[]), "nightly"), None);

    let custom = tags(&[("beta", "4.0.0-beta.1")]);
    assert_eq!(
      select_version(&custom, "beta").as_deref(),
      Some("4.0.0-beta.1")
    );
  }

  #[tokio::test]
  async fn check_published_queries_encoded_path_and_returns_package() {
    let (registry, seen, server) = mock_registry(vec![(
      "200 OK",
      r#"{"latest":"1.2.3","nightly":"2.0.0-nightly.1"}"#,
    )])
    .await;
    let client = reqwest::Client::new();

    let pkg = check_published_at(
      &client,
      &registry,
      "@scope/pkg",
      "latest",
      Duration::from_millis(1),
    )
    .await
    .unwrap()
    .unwrap();
    server.await.unwrap();

    assert_eq!(pkg.name, "@scope/pkg");
    assert_eq!(pkg.version, "1.2.3");
    assert_eq!(
      seen.lock().unwrap().as_slice(),
      ["/-/package/@scope%2fpkg/dist-tags"]
    );
  }

  #[tokio::test]
  async fn check_published_treats_404_and_other_4xx_as_unpublished_without_retry() {
    for status in ["404 Not Found", "400 Bad Request"] {
      let (registry, seen, server) = mock_registry(vec![(status, r#"{"error":"nope"}"#)]).await;
      let client = reqwest::Client::new();

      let pkg = check_published_at(
        &client,
        &registry,
        "missing-pkg",
        "latest",
        Duration::from_millis(1),
      )
      .await
      .unwrap();
      server.await.unwrap();

      assert!(pkg.is_none(), "expected None for {status}");
      assert_eq!(seen.lock().unwrap().len(), 1, "should not retry {status}");
    }
  }

  #[tokio::test]
  async fn check_published_retries_transient_http_errors_and_invalid_json() {
    let (registry, seen, server) = mock_registry(vec![
      ("429 Too Many Requests", ""),
      ("503 Service Unavailable", ""),
      ("200 OK", r#"{"latest":"1.0.0"}"#),
    ])
    .await;
    let client = reqwest::Client::new();

    let pkg = check_published_at(
      &client,
      &registry,
      "flaky-pkg",
      "latest",
      Duration::from_millis(1),
    )
    .await
    .unwrap()
    .unwrap();
    server.await.unwrap();

    assert_eq!(pkg.version, "1.0.0");
    assert_eq!(seen.lock().unwrap().len(), 3);

    let (registry, seen, server) = mock_registry(vec![
      ("200 OK", "not-json"),
      ("200 OK", r#"{"latest":"2.0.0"}"#),
    ])
    .await;
    let pkg = check_published_at(
      &client,
      &registry,
      "corrupt-once",
      "latest",
      Duration::from_millis(1),
    )
    .await
    .unwrap()
    .unwrap();
    server.await.unwrap();

    assert_eq!(pkg.version, "2.0.0");
    assert_eq!(seen.lock().unwrap().len(), 2);
  }

  #[tokio::test]
  async fn check_published_errors_after_exhausting_retries() {
    let (registry, seen, server) = mock_registry(vec![
      ("500 Internal Server Error", ""),
      ("500 Internal Server Error", ""),
      ("500 Internal Server Error", ""),
    ])
    .await;
    let client = reqwest::Client::new();

    let err = check_published_at(
      &client,
      &registry,
      "down-pkg",
      "latest",
      Duration::from_millis(1),
    )
    .await
    .unwrap_err();
    server.await.unwrap();

    assert!(err.to_string().contains("HTTP 500"), "{err}");
    assert_eq!(seen.lock().unwrap().len(), 3);

    let (registry, seen, server) =
      mock_registry(vec![("200 OK", "{"), ("200 OK", "{"), ("200 OK", "{")]).await;
    let err = check_published_at(
      &client,
      &registry,
      "bad-json-pkg",
      "latest",
      Duration::from_millis(1),
    )
    .await
    .unwrap_err();
    server.await.unwrap();

    assert!(
      err
        .to_string()
        .contains("parsing npm response for bad-json-pkg"),
      "{err}"
    );
    assert_eq!(seen.lock().unwrap().len(), 3);
  }

  #[tokio::test]
  async fn check_published_skips_nightly_only_package_on_latest_tag() {
    let (registry, _seen, server) =
      mock_registry(vec![("200 OK", r#"{"latest":"0.0.0-nightly.1"}"#)]).await;
    let client = reqwest::Client::new();

    let pkg = check_published_at(
      &client,
      &registry,
      "nightly-only",
      "latest",
      Duration::from_millis(1),
    )
    .await
    .unwrap();
    server.await.unwrap();

    assert!(pkg.is_none());
  }
}
