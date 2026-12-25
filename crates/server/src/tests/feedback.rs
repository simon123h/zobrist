use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::Preview;
use super::storage::ONE;

const SEND: &str = "/api/feedback";
const ALL: &str = "/api/admin/feedback";

fn send(code: &str, body: &Value) -> Request<Body> {
    Request::post(SEND)
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn message(text: &str) -> Value {
    json!({"text":text,"app":"web"})
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

impl Preview {
    async fn all_feedback(&self) -> Value {
        self.get(ALL, &self.alice, StatusCode::OK).await
    }

    async fn mark(&self, path: &str, code: &str, body: &Value, status: StatusCode) -> Value {
        let request = Request::put(format!("{ALL}/{path}"))
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        self.api(request, status).await
    }

    fn feedback_of(&self, account: &str) -> PathBuf {
        self.directory
            .path()
            .join("config.json.analyses")
            .join(hex::encode(Sha256::digest(account)))
            .join("feedback")
    }
}

#[tokio::test]
async fn an_administrator_reads_what_a_player_sent_and_marks_it_as_done() {
    let mut preview = Preview::administered(&json!({}));
    assert_eq!(preview.all_feedback().await, json!({"items":[]}));
    let before = now();
    let sent =
        json!({"text":"  The board flips.\n\nOn a phone. ","app":"desktop","version":"0.6.0"});
    assert_eq!(
        preview.api(send(&preview.bob, &sent), StatusCode::OK).await,
        Value::Null
    );
    let all = preview.all_feedback().await;
    let id = all["items"][0]["id"].as_str().unwrap();
    let time = all["items"][0]["time"].as_u64().unwrap();
    assert!((before..=now()).contains(&time));
    assert!(id.starts_with(&format!("{time}-")));
    let mut entry = json!({
        "id":id, "time":time, "account":{"id":"bob","name":"Bob"}, "app":"desktop",
        "version":"0.6.0", "text":"The board flips.\n\nOn a phone.", "done":false
    });
    assert_eq!(all, json!({"items":[entry]}));

    let path = format!("bob/{id}");
    entry["done"] = json!(true);
    assert_eq!(
        preview
            .mark(&path, &preview.alice, &json!({"done":true}), StatusCode::OK)
            .await,
        entry
    );
    preview.configure(&json!({}));
    assert_eq!(preview.all_feedback().await, json!({"items":[entry]}));
    entry["done"] = json!(false);
    assert_eq!(
        preview
            .mark(
                &path,
                &preview.alice,
                &json!({"done":false}),
                StatusCode::OK
            )
            .await,
        entry
    );
}

#[tokio::test]
async fn only_an_administrator_reads_and_marks_feedback() {
    let preview = Preview::administered(&json!({}));
    preview
        .api(send(&preview.bob, &message("Mine")), StatusCode::OK)
        .await;
    let all = preview.all_feedback().await;
    let path = format!("bob/{}", all["items"][0]["id"].as_str().unwrap());
    let refusal = json!({"error":"Only for administrators."});
    assert_eq!(
        preview.get(ALL, &preview.bob, StatusCode::FORBIDDEN).await,
        refusal
    );
    let done = json!({"done":true});
    assert_eq!(
        preview
            .mark(&path, &preview.bob, &done, StatusCode::FORBIDDEN)
            .await,
        refusal
    );
    assert_eq!(preview.all_feedback().await, all);
}

#[tokio::test]
async fn feedback_shows_the_account_of_its_sender_and_the_newest_first() {
    let preview = Preview::administered(&json!({
        "workos":{"clientId":"client_preview"}, "signUp":"open"
    }));
    let browser = preview.login("One").await;
    let mut request = browser.save("");
    *request.uri_mut() = SEND.parse().unwrap();
    *request.body_mut() = Body::from(message("From Google").to_string());
    preview.api(request, StatusCode::OK).await;
    preview
        .api(send(&preview.bob, &message("Older")), StatusCode::OK)
        .await;
    let folder = preview.feedback_of("bob");
    let file = fs::read_dir(&folder).unwrap().next().unwrap().unwrap();
    fs::rename(file.path(), folder.join("1700000000-0123abcd.json")).unwrap();

    let all = preview.all_feedback().await;
    let id = &all["items"][0]["id"];
    let time = &all["items"][0]["time"];
    assert_eq!(
        all["items"],
        json!([
            {"id":id, "time":time, "app":"web", "text":"From Google", "done":false,
             "account":{"id":ONE,"name":"Alice","email":"same@example.test"}},
            {"id":"1700000000-0123abcd", "time":1_700_000_000, "app":"web", "text":"Older",
             "done":false, "account":{"id":"bob","name":"Bob"}}
        ])
    );
}

#[tokio::test]
async fn an_account_that_waits_or_is_blocked_sends_no_feedback() {
    let preview = Preview::administered(&json!({"workos":{"clientId":"client_preview"}}));
    let browser = preview.login("One").await;
    let mut request = browser.save("");
    *request.uri_mut() = SEND.parse().unwrap();
    *request.body_mut() = Body::from(message("Let me in").to_string());
    assert_eq!(
        preview.api(request, StatusCode::FORBIDDEN).await,
        json!({"error":"This account waits for approval."})
    );
    let anonymous = Request::post(SEND)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(message("Hello").to_string()))
        .unwrap();
    preview.api(anonymous, StatusCode::UNAUTHORIZED).await;
    let block = Request::put("/api/admin/accounts/bob")
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"state":"blocked","storageBytes":0}"#))
        .unwrap();
    preview.api(block, StatusCode::OK).await;
    assert_eq!(
        preview
            .api(
                send(&preview.bob, &message("Unblock me")),
                StatusCode::FORBIDDEN
            )
            .await,
        json!({"error":"This account is blocked."})
    );
    assert_eq!(preview.all_feedback().await, json!({"items":[]}));
}

#[tokio::test]
async fn feedback_that_is_empty_too_long_or_malformed_is_refused() {
    let preview = Preview::administered(&json!({}));
    let too_long = json!({"error":"Your feedback is longer than 10,000 characters. Shorten it."});
    for (body, status, error) in [
        (
            message(" \n "),
            StatusCode::BAD_REQUEST,
            json!({"error":"Enter your feedback."}),
        ),
        (
            message(&"é".repeat(10_001)),
            StatusCode::PAYLOAD_TOO_LARGE,
            too_long.clone(),
        ),
        (
            message(&"a".repeat(200_000)),
            StatusCode::PAYLOAD_TOO_LARGE,
            too_long,
        ),
        (
            json!({"text":"Hi","app":"web","version":"1\n2"}),
            StatusCode::BAD_REQUEST,
            json!({"error":"Invalid version."}),
        ),
        (
            json!({"text":"Hi","app":"web","version":"1".repeat(41)}),
            StatusCode::BAD_REQUEST,
            json!({"error":"Invalid version."}),
        ),
        (
            json!({"text":"Hi","app":"phone"}),
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"error":"Invalid feedback."}),
        ),
        (
            json!({"text":"Hi","app":"web","done":true}),
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"error":"Invalid feedback."}),
        ),
    ] {
        assert_eq!(preview.api(send(&preview.bob, &body), status).await, error);
    }
    assert_eq!(preview.all_feedback().await, json!({"items":[]}));
    let longest = message(&"♞".repeat(10_000));
    preview
        .api(send(&preview.bob, &longest), StatusCode::OK)
        .await;
}

#[tokio::test]
async fn an_account_sends_twenty_messages_in_a_day_and_others_are_not_affected() {
    let preview = Preview::administered(&json!({}));
    for number in 1..=20 {
        let body = message(&format!("Number {number}"));
        preview.api(send(&preview.bob, &body), StatusCode::OK).await;
    }
    let one_more = message("One more");
    assert_eq!(
        preview
            .api(send(&preview.bob, &one_more), StatusCode::TOO_MANY_REQUESTS)
            .await,
        json!({"error":"You sent 20 messages within 24 hours. Try again later."})
    );
    preview
        .api(send(&preview.alice, &one_more), StatusCode::OK)
        .await;

    let folder = preview.feedback_of("bob");
    let first = fs::read_dir(&folder).unwrap().next().unwrap().unwrap();
    let yesterday = now() - 24 * 60 * 60;
    fs::rename(
        first.path(),
        folder.join(format!("{yesterday}-0123abcd.json")),
    )
    .unwrap();
    preview
        .api(send(&preview.bob, &one_more), StatusCode::OK)
        .await;
    assert_eq!(
        preview.all_feedback().await["items"]
            .as_array()
            .unwrap()
            .len(),
        22
    );
}

#[tokio::test]
async fn feedback_needs_no_storage_and_never_appears_as_an_analysis() {
    let mut preview = Preview::administered(&json!({"storage":{"totalBytes":0,"accountBytes":0}}));
    preview
        .api(send(&preview.bob, &message("Full")), StatusCode::OK)
        .await;
    for _ in 0..2 {
        assert_eq!(
            preview.get("/api/me", &preview.bob, StatusCode::OK).await["usedBytes"],
            0
        );
        assert_eq!(
            preview
                .get("/api/analyses", &preview.bob, StatusCode::OK)
                .await,
            json!({"items":[]})
        );
        preview.configure(&json!({}));
    }
}

#[tokio::test]
async fn a_damaged_message_hides_only_itself() {
    let preview = Preview::administered(&json!({}));
    preview
        .api(send(&preview.bob, &message("Intact")), StatusCode::OK)
        .await;
    let damaged = preview.feedback_of("bob").join("1700000000-0123abcd.json");
    fs::write(damaged, b"{\"text\":\"Cut").unwrap();
    let all = preview.all_feedback().await;
    assert_eq!(all["items"].as_array().unwrap().len(), 1);
    assert_eq!(all["items"][0]["text"], "Intact");
    assert_eq!(
        all["warning"],
        "Some feedback is hidden because its file is damaged."
    );
}

#[tokio::test]
async fn marking_reaches_nothing_but_feedback() {
    let preview = Preview::administered(&json!({}));
    preview.create_analysis().await;
    let done = json!({"done":true});
    for path in [
        "bob/1700000000-0123abcd",
        "nobody/1700000000-0123abcd",
        "alice/..%2Faccount",
        "alice/1700000000-..%2F..%2Fab",
        "alice/+170000000-0123abcd",
        "alice/account",
    ] {
        assert_eq!(
            preview
                .mark(path, &preview.alice, &done, StatusCode::NOT_FOUND)
                .await,
            json!({"error":"Feedback not found."})
        );
    }
    assert_eq!(
        preview
            .mark(
                "bob/1700000000-0123abcd",
                &preview.alice,
                &json!({"done":"yes"}),
                StatusCode::UNPROCESSABLE_ENTITY
            )
            .await,
        json!({"error":"Invalid feedback state."})
    );
}
