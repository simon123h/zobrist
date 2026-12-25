use std::io::{Read as _, Write as _};
use std::net::TcpListener;
use std::sync::mpsc::{Receiver, channel};
use std::{fs, thread};

use axum::http::StatusCode;
use serde_json::{Value, json};

use super::{Preview, router};
use crate::downloads::Bucket;

const URI: &str = "/api/collections/archive/download";
const NOT_OFFERED: &str = "This collection has no such download.";

/// A storage service on this computer that answers every request alike and tells what was asked.
struct Service {
    endpoint: String,
    requests: Receiver<String>,
}

impl Service {
    fn new(status: &'static str, content: String) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (sender, requests) = channel();
        thread::spawn(move || {
            for connection in listener.incoming() {
                let mut connection = connection.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    connection.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                let line = String::from_utf8(request).unwrap();
                sender
                    .send(line.lines().next().unwrap().to_owned())
                    .unwrap();
                write!(
                    connection,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}",
                    content.len()
                )
                .unwrap();
            }
        });
        Self { endpoint, requests }
    }
}

fn settings(endpoint: &str) -> Value {
    json!({"endpoint":endpoint,"region":"eu-1","bucket":"offline-games",
        "keyId":"test-key-id","key":"test-secret"})
}

impl Preview {
    fn downloads(settings: &Value) -> Self {
        let mut preview = Self::new();
        let config = preview.directory.path().join("config.json");
        fs::write(
            preview.directory.path().join("config.json.downloads"),
            settings.to_string(),
        )
        .unwrap();
        preview.app = router(&config, None).unwrap();
        preview
    }
}

fn version(digit: &str, date: &str) -> Value {
    json!({"sha256":digit.repeat(64),"date":date,"bytes":10_465_207_025_u64,"formatVersion":3,
        "games":13_479_082,"notice":"Games by Ada.\nChanged by Bob."})
}

fn two_versions() -> String {
    json!([version("b", "2027-01-01"), version("a", "2026-12-01")]).to_string()
}

#[test]
fn links_have_the_signature_that_amazons_own_library_computes() {
    let directory = tempfile::tempdir().unwrap();
    let config = directory.path().join("config.json");
    // 25 December 2026, 15:30:00 UTC. The links come from botocore 1.45.8 with path-style addresses.
    for (endpoint, expected) in [
        (
            "https://s3.example.com",
            "https://s3.example.com/offline-games/abababababababababababababababababababababababababababababababab?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-key-id%2F20261225%2Feu-1%2Fs3%2Faws4_request&X-Amz-Date=20261225T153000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=abbab7ac1ab104d3ae310f548de5a0225e43e402f353ab255b18677950f71225",
        ),
        (
            "http://127.0.0.1:9000/",
            "http://127.0.0.1:9000/offline-games/abababababababababababababababababababababababababababababababab?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test-key-id%2F20261225%2Feu-1%2Fs3%2Faws4_request&X-Amz-Date=20261225T153000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=d3f883e2ee714bd6f5f2dde9bbd05df1280cc1f0d2c304bf791e80c792b7d1e5",
        ),
    ] {
        fs::write(
            directory.path().join("config.json.downloads"),
            settings(endpoint).to_string(),
        )
        .unwrap();
        let bucket = Bucket::beside(&config).unwrap().unwrap();
        assert_eq!(
            bucket.link(&"ab".repeat(32), 1_798_212_600, 3600).unwrap(),
            expected
        );
    }
}

#[tokio::test]
async fn a_download_describes_the_newest_file_and_links_to_it_for_one_hour() {
    let service = Service::new("200 OK", two_versions());
    let preview = Preview::downloads(&settings(&service.endpoint));
    let mut answer = preview.get(URI, &preview.bob, StatusCode::OK).await;

    let asked = service.requests.recv().unwrap();
    assert!(
        asked.starts_with("GET /offline-games/archive.json?X-Amz-Algorithm=AWS4-HMAC-SHA256&"),
        "{asked}"
    );
    assert!(asked.contains("&X-Amz-Expires=60&"), "{asked}");
    let link = answer["url"].take();
    let link = link.as_str().unwrap();
    let file = format!("{}/offline-games/{}?", service.endpoint, "b".repeat(64));
    assert!(link.starts_with(&file), "{link}");
    assert!(link.contains("&X-Amz-Expires=3600&"), "{link}");
    assert!(!link.contains("test-secret"), "{link}");
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs();
    let left = answer["expiresAt"].take().as_u64().unwrap() - now;
    assert!((3590..=3600).contains(&left), "{left}");
    assert_eq!(
        answer,
        json!({"sha256":"b".repeat(64),"date":"2027-01-01","bytes":10_465_207_025_u64,
            "formatVersion":3,"games":13_479_082,"notice":"Games by Ada.\nChanged by Bob.",
            "url":null,"expiresAt":null})
    );
}

#[tokio::test]
async fn an_earlier_version_is_there_as_long_as_the_list_names_it() {
    let service = Service::new("200 OK", two_versions());
    let preview = Preview::downloads(&settings(&service.endpoint));
    let earlier = format!("{URI}?sha256={}", "a".repeat(64));
    let answer = preview.get(&earlier, &preview.bob, StatusCode::OK).await;
    assert_eq!(answer["sha256"], "a".repeat(64));
    assert_eq!(answer["date"], "2026-12-01");
    let file = format!("{}/offline-games/{}?", service.endpoint, "a".repeat(64));
    assert!(answer["url"].as_str().unwrap().starts_with(&file));

    for unknown in [&"c".repeat(64), "", "..%2Farchive.json"] {
        let uri = format!("{URI}?sha256={unknown}");
        assert_eq!(
            preview.get(&uri, &preview.bob, StatusCode::NOT_FOUND).await,
            json!({"error":NOT_OFFERED})
        );
    }
    preview
        .get(
            &format!("{URI}?file=archive.json"),
            &preview.bob,
            StatusCode::BAD_REQUEST,
        )
        .await;
}

#[tokio::test]
async fn a_foreign_collection_looks_like_one_without_a_download() {
    let refused = json!({"error":NOT_OFFERED});
    let service = Service::new("200 OK", two_versions());
    let preview = Preview::downloads(&settings(&service.endpoint));
    for id in ["archive", "missing", "..%2Fclub"] {
        let uri = format!("/api/collections/{id}/download");
        let answer = preview
            .get(&uri, &preview.alice, StatusCode::NOT_FOUND)
            .await;
        assert_eq!(answer, refused);
    }
    assert!(service.requests.try_recv().is_err());

    let gone = Service::new("404 Not Found", "<Error/>".into());
    let empty = Service::new("200 OK", "[]".into());
    for service in [gone, empty] {
        let preview = Preview::downloads(&settings(&service.endpoint));
        let answer = preview.get(URI, &preview.bob, StatusCode::NOT_FOUND).await;
        assert_eq!(answer, refused);
    }
    let without = Preview::new();
    let answer = without.get(URI, &without.bob, StatusCode::NOT_FOUND).await;
    assert_eq!(answer, refused);
}

#[tokio::test]
async fn a_storage_that_fails_is_no_missing_download_and_leaves_searches_alone() {
    let closed = TcpListener::bind("127.0.0.1:0").unwrap();
    let unreachable = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    let mut damaged = version("a", "2026-12-01");
    damaged["sha256"] = json!("../archive.json");
    let services = [
        ("403 Forbidden", two_versions()),
        ("500 Internal Server Error", String::new()),
        ("200 OK", "{}".into()),
        ("200 OK", json!([damaged]).to_string()),
    ]
    .map(|(status, content)| Service::new(status, content));
    let endpoints = services
        .iter()
        .map(|service| service.endpoint.clone())
        .chain([unreachable]);
    for endpoint in endpoints {
        let preview = Preview::downloads(&settings(&endpoint));
        assert_eq!(
            preview
                .get(URI, &preview.bob, StatusCode::BAD_GATEWAY)
                .await,
            json!({"error":"Downloads are not available right now. Try again later."})
        );
        let search = preview
            .get(
                "/api/collections/archive/position",
                &preview.bob,
                StatusCode::OK,
            )
            .await;
        assert_eq!(search["total"], 101);
    }
}

#[test]
fn invalid_settings_stop_the_server_without_showing_the_key() {
    let preview = Preview::new();
    let config = preview.directory.path().join("config.json");
    let good = settings("https://storage.example");
    let mut cases = vec![json!("test-secret")];
    for (name, value) in [
        ("endpoint", json!("http://storage.example")),
        ("endpoint", json!("https://storage.example/folder")),
        ("endpoint", json!("https://user@storage.example")),
        ("bucket", json!("offline/other")),
        ("region", json!("")),
        ("keyId", json!("id&X-Amz-Expires=9")),
        ("key", json!("")),
        ("key", json!(["test-secret"])),
        ("test-secret", json!(1)),
    ] {
        let mut settings = good.clone();
        settings[name] = value;
        cases.push(settings);
    }
    for case in cases {
        fs::write(
            preview.directory.path().join("config.json.downloads"),
            case.to_string(),
        )
        .unwrap();
        let error = router(&config, None).unwrap_err().to_string();
        assert!(error.starts_with("Invalid download "), "{case}: {error}");
        assert!(!error.contains("test-secret"), "{error}");
    }
}
