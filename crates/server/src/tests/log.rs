use std::fs;
use std::path::PathBuf;
#[cfg(unix)]
use std::process::Command;
#[cfg(unix)]
use std::sync::mpsc::{Receiver, TryRecvError, channel};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
#[cfg(unix)]
use tower::ServiceExt;

use super::Preview;
use super::storage::ONE;

const LOG: &str = "/api/admin/log";

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

impl Preview {
    async fn log(&self) -> Value {
        self.get(LOG, &self.alice, StatusCode::OK).await
    }

    /// The entries without their times, newest first.
    pub(super) async fn logged(&self) -> Vec<Value> {
        let mut entries = self.log().await["entries"].as_array().unwrap().clone();
        for entry in &mut entries {
            entry.as_object_mut().unwrap().remove("time").unwrap();
        }
        entries
    }

    async fn put_standing(&self, id: &str, standing: &Value, status: StatusCode) {
        let request = Request::put(format!("/api/admin/accounts/{id}"))
            .header(header::AUTHORIZATION, format!("Bearer {}", self.alice))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(standing.to_string()))
            .unwrap();
        self.api(request, status).await;
    }

    pub(super) fn log_folder(&self) -> PathBuf {
        self.directory
            .path()
            .join("config.json.analyses")
            .join("log")
    }
}

fn with_sign_in() -> Preview {
    Preview::administered(&json!({"workos":{"clientId":"client_preview"},"signUp":"approval"}))
}

#[tokio::test]
async fn the_log_shows_sign_ins_and_decisions_newest_first() {
    let mut preview = with_sign_in();
    let start = now();
    assert_eq!(
        preview.log().await,
        json!({"entries":[],"people":[],"more":false})
    );

    preview.login("One").await;
    for (state, bytes) in [
        ("active", 4096),
        ("active", 4096),
        ("active", 8192),
        ("blocked", 8192),
        ("active", 8192),
    ] {
        let standing = json!({"state":state,"storageBytes":bytes});
        preview.put_standing(ONE, &standing, StatusCode::OK).await;
    }
    preview.login("One").await;

    let expected = [
        json!({"by":ONE,"kind":"signedIn"}),
        json!({"by":"alice","kind":"activated","account":ONE,"storageBytes":8192}),
        json!({"by":"alice","kind":"blocked","account":ONE}),
        json!({"by":"alice","kind":"storageChanged","account":ONE,"storageBytes":8192}),
        json!({"by":"alice","kind":"activated","account":ONE,"storageBytes":4096}),
        json!({"by":ONE,"kind":"signedUp"}),
    ];
    assert_eq!(preview.logged().await, expected);
    let log = preview.log().await;
    assert_eq!(
        log["people"],
        json!([
            {"id":"alice","name":"Alice"},
            {"id":ONE,"name":"Alice","email":"same@example.test"}
        ])
    );
    assert_eq!(log["more"], false);
    for entry in log["entries"].as_array().unwrap() {
        let time = entry["time"].as_u64().unwrap();
        assert!((start..=now()).contains(&time));
    }

    preview.configure(&json!({}));
    assert_eq!(preview.logged().await, expected);
    assert_eq!(
        preview.get(LOG, &preview.bob, StatusCode::FORBIDDEN).await,
        json!({"error":"Only for administrators."})
    );
}

#[tokio::test]
async fn refused_decisions_leave_no_entry() {
    let preview = with_sign_in();
    let blocked = json!({"state":"blocked","storageBytes":0});
    preview
        .put_standing("alice", &blocked, StatusCode::CONFLICT)
        .await;
    preview
        .put_standing("nobody", &blocked, StatusCode::NOT_FOUND)
        .await;
    assert_eq!(preview.logged().await, Vec::<Value>::new());
}

#[tokio::test]
async fn entries_stay_for_ninety_days_and_a_cut_off_entry_hides_only_itself() {
    let preview = with_sign_in();
    let folder = preview.log_folder();
    fs::create_dir_all(&folder).unwrap();
    let today = now() / 86_400;
    let entry = |by: &str, days: u64| {
        let time = (today - days) * 86_400;
        format!("\n{}", json!({"time":time,"by":by,"kind":"signedIn"}))
    };
    fs::write(
        folder.join(format!("{}.jsonl", today - 91)),
        entry("alice", 91),
    )
    .unwrap();
    fs::write(
        folder.join(format!("{}.jsonl", today - 90)),
        entry("bob", 90),
    )
    .unwrap();
    fs::write(
        folder.join(format!("{today}.jsonl")),
        format!("{}\n{{\"time\":1,\"by\":\"al", entry("alice", 0)),
    )
    .unwrap();

    preview.login("One").await;
    assert_eq!(
        preview.logged().await,
        [
            json!({"by":ONE,"kind":"signedUp"}),
            json!({"by":"alice","kind":"signedIn"}),
            json!({"by":"bob","kind":"signedIn"}),
        ]
    );
    assert_eq!(
        preview.log().await["warning"],
        "Some entries are hidden because they are damaged."
    );
    assert!(!folder.join(format!("{}.jsonl", today - 91)).exists());
}

#[tokio::test]
async fn old_entries_go_without_a_new_one() {
    let mut preview = with_sign_in();
    let folder = preview.log_folder();
    fs::create_dir_all(&folder).unwrap();
    let day = now() / 86_400 - 91;
    let old = folder.join(format!("{day}.jsonl"));
    let entry = json!({"time":day * 86_400,"by":"bob","kind":"signedIn"});
    fs::write(&old, format!("\n{entry}")).unwrap();
    assert_eq!(preview.logged().await, Vec::<Value>::new());
    assert!(!old.exists());

    fs::write(&old, format!("\n{entry}")).unwrap();
    preview.configure(&json!({}));
    for _ in 0..100 {
        if old.exists() {
            thread::sleep(Duration::from_millis(50));
        }
    }
    assert!(!old.exists());
}

#[tokio::test]
async fn the_log_shows_the_thousand_newest_entries_and_says_that_there_are_more() {
    let preview = with_sign_in();
    let folder = preview.log_folder();
    fs::create_dir_all(&folder).unwrap();
    let today = now() / 86_400;
    let line = |by: &str| format!("\n{}", json!({"time":1,"by":by,"kind":"signedIn"}));
    fs::write(
        folder.join(format!("{}.jsonl", today - 1)),
        format!("{}{}", line("alice"), line("bob").repeat(999)),
    )
    .unwrap();
    let log = preview.log().await;
    assert_eq!(log["entries"].as_array().unwrap().len(), 1000);
    assert_eq!(log["more"], false);

    preview.login("One").await;
    let log = preview.log().await;
    assert_eq!(log["entries"].as_array().unwrap().len(), 1000);
    assert_eq!(log["entries"][0]["by"], ONE);
    assert_eq!(log["entries"][999]["by"], "bob");
    assert_eq!(log["more"], true);
}

#[tokio::test]
async fn an_account_stays_as_it_is_when_the_log_cannot_be_written() {
    let preview = with_sign_in();
    // A file in the place of the folder stops every write, whoever runs the test.
    fs::create_dir_all(preview.log_folder().parent().unwrap()).unwrap();
    fs::write(preview.log_folder(), "").unwrap();
    preview
        .put_standing(
            "bob",
            &json!({"state":"blocked","storageBytes":0}),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
        .await;
    let bob = preview.get("/api/me", &preview.bob, StatusCode::OK).await;
    assert_eq!(bob["state"], "active");
}

/// Sends a request from a thread of its own, so that a server that hangs cannot stop the test.
#[cfg(unix)]
fn send(app: &Router, request: Request<Body>) -> Receiver<StatusCode> {
    let (sender, receiver) = channel();
    let app = app.clone();
    thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let response = runtime.block_on(app.oneshot(request)).unwrap();
        sender.send(response.status())
    });
    receiver
}

#[cfg(unix)]
#[test]
fn everyone_else_goes_on_while_a_decision_waits_for_the_disk() {
    everyone_else_goes_on_during(
        "/api/admin/accounts/bob",
        &json!({"state":"active","storageBytes":8192}),
    );
}

#[cfg(unix)]
#[test]
fn everyone_else_goes_on_while_new_limits_wait_for_the_disk() {
    everyone_else_goes_on_during(
        "/api/admin/limits",
        &json!({"freeBytes":4096,"plusBytes":8192,"totalBytes":1_000_000}),
    );
}

#[cfg(unix)]
fn everyone_else_goes_on_during(path: &str, change: &Value) {
    const PATIENCE: Duration = Duration::from_secs(10);
    let preview = with_sign_in();
    let folder = preview.log_folder();
    fs::create_dir_all(&folder).unwrap();
    // Whoever opens a pipe to write waits for a reader, as for a disk that hangs. The day can
    // change during the test.
    let today = now() / 86_400;
    let days = [today, today + 1].map(|day| folder.join(format!("{day}.jsonl")));
    assert!(
        Command::new("mkfifo")
            .args(&days)
            .status()
            .unwrap()
            .success()
    );
    let request = |method: &str, path: &str, code: &str, body: &Value| {
        Request::builder()
            .method(method)
            .uri(path)
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };

    let decision = send(&preview.app, request("PUT", path, &preview.alice, change));
    for _ in 0..20 {
        thread::sleep(Duration::from_millis(10));
        let profile = request("GET", "/api/me", &preview.bob, &Value::Null);
        assert_eq!(
            send(&preview.app, profile).recv_timeout(PATIENCE),
            Ok(StatusCode::OK)
        );
    }
    let game = json!({"title":"English","pgn":"1. c4 *"});
    let save = request("POST", "/api/analyses", &preview.bob, &game);
    assert_eq!(
        send(&preview.app, save).recv_timeout(PATIENCE),
        Ok(StatusCode::OK)
    );
    assert_eq!(decision.try_recv(), Err(TryRecvError::Empty));

    let _readers = days.map(|day| {
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(day)
            .unwrap()
    });
    decision.recv_timeout(PATIENCE).unwrap();
}
