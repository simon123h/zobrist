use std::fs;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::storage::ONE;
use super::{Preview, arguments};
use crate::mail::Failure;
use crate::reports::Reports;

const EMAIL: &str = "/api/admin/email";
const KEY: &str = "re_test_key";

/// Stands in for Resend. It accepts one key and records what it would send.
#[derive(Clone, Default)]
struct Resend {
    sent: Arc<Mutex<Vec<Value>>>,
    unreachable: Arc<Mutex<bool>>,
}

impl Resend {
    fn attach(&self, preview: &mut Preview) {
        let path = preview.directory.path().join("config.json");
        let mut options = arguments(&path, &["--port", "8134"]);
        let resend = self.clone();
        options.post = Arc::new(move |key: &str, email: &Value| {
            if *resend.unreachable.lock().unwrap() {
                return Err(Failure::Unreachable);
            }
            if key != KEY {
                return Err(Failure::Refused);
            }
            resend.sent.lock().unwrap().push(email.clone());
            Ok(())
        });
        preview.app = crate::router(&options, Reports::default(), super::workos::exchange).unwrap();
    }

    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *self.sent.lock().unwrap())
    }
}

impl Preview {
    fn with_email(resend: &Resend) -> Self {
        let mut preview = Self::administered(&json!({
            "workos":{"clientId":"client_preview"}, "signUp":"open"
        }));
        resend.attach(&mut preview);
        preview
    }

    async fn email(&self, method: &str, code: &str, body: &Value, status: StatusCode) -> Value {
        let request = Request::builder()
            .method(method)
            .uri(EMAIL)
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        self.api(request, status).await
    }

    async fn turn_on(&self) {
        let settings = json!({"to":"team@example.test","key":KEY});
        assert_eq!(
            self.email("PUT", &self.alice, &settings, StatusCode::OK)
                .await,
            json!({"to":"team@example.test"})
        );
    }

    async fn bob_sends(&self, text: &str) {
        let request = Request::post("/api/feedback")
            .header(header::AUTHORIZATION, format!("Bearer {}", self.bob))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"text":text,"app":"desktop","version":"0.6.0"}).to_string(),
            ))
            .unwrap();
        self.api(request, StatusCode::OK).await;
    }

    async fn feedback(&self) -> Vec<Value> {
        self.get("/api/admin/feedback", &self.alice, StatusCode::OK)
            .await["items"]
            .as_array()
            .unwrap()
            .clone()
    }
}

#[tokio::test]
async fn emails_start_after_a_test_email_and_survive_a_restart() {
    let resend = Resend::default();
    let mut preview = Preview::with_email(&resend);
    assert_eq!(
        preview.get(EMAIL, &preview.alice, StatusCode::OK).await,
        Value::Null
    );
    preview.bob_sends("Too early").await;
    assert_eq!(resend.take(), Vec::<Value>::new());

    preview.turn_on().await;
    assert_eq!(
        resend.take(),
        [json!({
            "from":"Zobrist feedback <no-reply@example.test>",
            "to":["team@example.test"],
            "subject":"Zobrist can send you feedback",
            "text":"This is a test. From now on, each new feedback arrives at this address."
        })]
    );
    let file = preview
        .directory
        .path()
        .join("config.json.analyses/email.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    resend.attach(&mut preview);
    assert_eq!(
        preview.get(EMAIL, &preview.alice, StatusCode::OK).await,
        json!({"to":"team@example.test"})
    );
    preview.bob_sends("The engine stops.").await;
    assert_eq!(
        resend.take(),
        [json!({
            "from":"Zobrist feedback <no-reply@example.test>",
            "to":["team@example.test"],
            "subject":"Feedback from Bob",
            "text":"The engine stops.\n\nBob, bob\nDesktop 0.6.0"
        })]
    );

    let off = preview
        .email("DELETE", &preview.alice, &Value::Null, StatusCode::OK)
        .await;
    assert_eq!(off, Value::Null);
    assert!(!file.exists());
    preview.bob_sends("Too late").await;
    assert_eq!(resend.take(), Vec::<Value>::new());
    for item in preview.feedback().await {
        assert_eq!(item.get("notEmailed"), None);
    }
}

#[tokio::test]
async fn an_answer_to_the_email_goes_to_the_player() {
    let resend = Resend::default();
    let preview = Preview::with_email(&resend);
    preview.turn_on().await;
    resend.take();
    let browser = preview.login("One").await;
    let mut request = browser.save("");
    *request.uri_mut() = "/api/feedback".parse().unwrap();
    *request.body_mut() = Body::from(r#"{"text":"Hello","app":"web"}"#);
    preview.api(request, StatusCode::OK).await;
    assert_eq!(
        resend.take(),
        [json!({
            "from":"Zobrist feedback <no-reply@example.test>",
            "to":["team@example.test"],
            "subject":"Feedback from Alice",
            "text":"Hello\n\nAlice, same@example.test\nWeb",
            "reply_to":"same@example.test"
        })]
    );
    assert_eq!(preview.feedback().await[0]["account"]["id"], ONE);
}

#[tokio::test]
async fn a_name_with_line_breaks_stays_in_one_line_of_the_subject() {
    let resend = Resend::default();
    let mut preview = Preview::with_email(&resend);
    let users = preview.directory.path().join("config.json");
    let mut config: Value = serde_json::from_slice(&fs::read(&users).unwrap()).unwrap();
    config["users"][1]["name"] = format!("Bob\r\nBcc: {}", "x".repeat(200)).into();
    fs::write(&users, config.to_string()).unwrap();
    resend.attach(&mut preview);
    preview.turn_on().await;
    resend.take();
    preview.bob_sends("Hello").await;
    assert_eq!(
        resend.take()[0]["subject"],
        format!("Feedback from BobBcc: {}", "x".repeat(92))
    );
}

#[tokio::test]
async fn settings_that_resend_does_not_take_change_nothing() {
    let resend = Resend::default();
    let preview = Preview::with_email(&resend);
    preview.turn_on().await;
    let change = async |settings: Value, status, error: &str| {
        assert_eq!(
            preview
                .email("PUT", &preview.alice, &settings, status)
                .await,
            json!({"error":error})
        );
    };
    change(
        json!({"to":"other@example.test","key":"re_wrong"}),
        StatusCode::UNPROCESSABLE_ENTITY,
        "Resend refused the test email. Check the key and the domain of the address.",
    )
    .await;
    for to in [
        "",
        "team",
        "team@localhost",
        "a@b@example.test",
        "team@example.test>",
        "a b@example.test",
        "team@example.test\r\nBcc: x@example.test",
    ] {
        change(
            json!({"to":to,"key":KEY}),
            StatusCode::BAD_REQUEST,
            "Enter an email address.",
        )
        .await;
    }
    for key in ["", "re_1\r\nX: 1", &"k".repeat(201)] {
        change(
            json!({"to":"other@example.test","key":key}),
            StatusCode::BAD_REQUEST,
            "Enter the key from Resend.",
        )
        .await;
    }
    *resend.unreachable.lock().unwrap() = true;
    change(
        json!({"to":"other@example.test","key":KEY}),
        StatusCode::BAD_GATEWAY,
        "Resend did not take the test email. Try again later.",
    )
    .await;
    assert_eq!(
        preview.get(EMAIL, &preview.alice, StatusCode::OK).await,
        json!({"to":"team@example.test"})
    );
}

#[tokio::test]
async fn changes_at_the_same_time_leave_the_settings_that_a_restart_reads() {
    let resend = Resend::default();
    let mut preview = Preview::with_email(&resend);
    for _ in 0..200 {
        let changes = (0..8).map(|number| {
            let settings = json!({"to":format!("team{number}@example.test"),"key":KEY});
            let request = Request::builder()
                .method(if number % 4 == 0 { "DELETE" } else { "PUT" })
                .uri(EMAIL)
                .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(settings.to_string()))
                .unwrap();
            tokio::spawn(preview.app.clone().oneshot(request))
        });
        for change in changes.collect::<Vec<_>>() {
            assert_eq!(change.await.unwrap().unwrap().status(), StatusCode::OK);
        }
        let running = preview.get(EMAIL, &preview.alice, StatusCode::OK).await;
        resend.attach(&mut preview);
        assert_eq!(
            preview.get(EMAIL, &preview.alice, StatusCode::OK).await,
            running
        );
    }
}

#[tokio::test]
async fn feedback_is_kept_and_marked_when_its_email_does_not_leave() {
    let resend = Resend::default();
    let preview = Preview::with_email(&resend);
    preview.turn_on().await;
    *resend.unreachable.lock().unwrap() = true;
    preview.bob_sends("Lost").await;
    let kept = preview.feedback().await;
    assert_eq!(kept[0]["text"], "Lost");
    assert_eq!(kept[0]["notEmailed"], true);

    let mark = Request::put(format!(
        "/api/admin/feedback/bob/{}",
        kept[0]["id"].as_str().unwrap()
    ))
    .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
    .header(header::CONTENT_TYPE, "application/json")
    .body(Body::from(r#"{"done":true}"#))
    .unwrap();
    let marked = preview.api(mark, StatusCode::OK).await;
    assert_eq!(marked["done"], true);
    assert_eq!(marked["notEmailed"], true);
}

#[tokio::test]
async fn at_most_fifty_emails_leave_in_a_day() {
    let resend = Resend::default();
    let mut preview = Preview::new();
    let path = preview.directory.path().join("config.json");
    let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    config["users"][0]["administrator"] = json!(true);
    let codes: Vec<_> = (0..3)
        .map(|number| format!("{number}").repeat(40))
        .collect();
    for (number, code) in codes.iter().enumerate() {
        config["users"].as_array_mut().unwrap().push(json!({
            "id":format!("player{number}"), "name":"Player", "collections":[],
            "codeSha256":hex::encode(<sha2::Sha256 as sha2::Digest>::digest(code))
        }));
    }
    fs::write(&path, config.to_string()).unwrap();
    resend.attach(&mut preview);
    preview.turn_on().await;
    resend.take();
    for code in &codes {
        preview.bob.clone_from(code);
        for _ in 0..20 {
            preview.bob_sends("Hello").await;
        }
    }
    assert_eq!(resend.take().len(), 50);
    let missing = preview.feedback().await;
    let missing = missing.iter().filter(|item| item["notEmailed"] == true);
    assert_eq!(missing.count(), 10);
}

#[tokio::test]
async fn only_an_administrator_sees_and_changes_the_email_settings() {
    let resend = Resend::default();
    let preview = Preview::with_email(&resend);
    preview.turn_on().await;
    resend.take();
    let settings = json!({"to":"bob@example.test","key":KEY});
    for method in ["GET", "PUT", "DELETE"] {
        assert_eq!(
            preview
                .email(method, &preview.bob, &settings, StatusCode::FORBIDDEN)
                .await,
            json!({"error":"Only for administrators."})
        );
    }
    assert_eq!(resend.take(), Vec::<Value>::new());
    assert_eq!(
        preview.get(EMAIL, &preview.alice, StatusCode::OK).await,
        json!({"to":"team@example.test"})
    );
}

#[tokio::test]
async fn the_log_names_the_address_but_not_the_key() {
    let resend = Resend::default();
    let preview = Preview::with_email(&resend);
    preview
        .email("DELETE", &preview.alice, &Value::Null, StatusCode::OK)
        .await;
    preview.turn_on().await;
    preview
        .email("DELETE", &preview.alice, &Value::Null, StatusCode::OK)
        .await;
    let log = preview
        .get("/api/admin/log", &preview.alice, StatusCode::OK)
        .await;
    let [off, on] = [&log["entries"][0]["time"], &log["entries"][1]["time"]];
    assert_eq!(
        log["entries"],
        json!([
            {"time":off,"by":"alice","kind":"emailsOff"},
            {"time":on,"by":"alice","kind":"emailsOn","to":"team@example.test"}
        ])
    );
}
