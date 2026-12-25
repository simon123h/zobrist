use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};

use super::Preview;
use super::storage::ONE;

impl Preview {
    async fn choose(&self, id: &str, code: &str, tier: &str, status: StatusCode) -> Value {
        let request = Request::put(format!("/api/admin/accounts/{id}/tier"))
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"tier":tier}).to_string()))
            .unwrap();
        self.api(request, status).await
    }
}

#[tokio::test]
async fn an_administrator_changes_the_plan_and_nothing_else() {
    let mut preview =
        Preview::administered(&json!({"workos":{"clientId":"client_preview"},"signUp":"open"}));
    let browser = preview.login("One").await;
    let before = preview.api(browser.get("/api/me"), StatusCode::OK).await;
    assert_eq!(before["tier"], "free");
    let register = preview
        .choose(ONE, &preview.alice, "plus", StatusCode::OK)
        .await;
    assert_eq!(register["accounts"][2]["tier"], "plus");
    let mut expected = before.clone();
    expected["tier"] = json!("plus");
    assert_eq!(
        preview.api(browser.get("/api/me"), StatusCode::OK).await,
        expected
    );
    preview
        .choose("bob", &preview.alice, "plus", StatusCode::OK)
        .await;

    // Neither a restart, a new sign-in nor another decision takes the plan away.
    preview.configure(&json!({}));
    let browser = preview.login("One").await;
    let request = Request::put(format!("/api/admin/accounts/{ONE}"))
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({"state":"active","storageBytes":4096}).to_string(),
        ))
        .unwrap();
    preview.api(request, StatusCode::OK).await;
    expected["storageBytes"] = json!(4096);
    assert_eq!(
        preview.api(browser.get("/api/me"), StatusCode::OK).await,
        expected
    );
    let bob = preview.get("/api/me", &preview.bob, StatusCode::OK).await;
    assert_eq!(bob["tier"], "plus");
}

#[tokio::test]
async fn each_change_of_a_plan_is_one_entry_in_the_log() {
    let preview = Preview::administered(&json!({}));
    for tier in ["free", "plus", "plus", "free"] {
        preview
            .choose("bob", &preview.alice, tier, StatusCode::OK)
            .await;
    }
    let log = preview
        .get("/api/admin/log", &preview.alice, StatusCode::OK)
        .await;
    let [free, plus] = [&log["entries"][0]["time"], &log["entries"][1]["time"]];
    assert_eq!(
        log["entries"],
        json!([
            {"time":free,"by":"alice","kind":"tierChanged","account":"bob","tier":"free"},
            {"time":plus,"by":"alice","kind":"tierChanged","account":"bob","tier":"plus"}
        ])
    );
    assert_eq!(
        log["people"],
        json!([{"id":"alice","name":"Alice"},{"id":"bob","name":"Bob"}])
    );
}

#[tokio::test]
async fn only_an_administrator_chooses_and_only_a_known_plan() {
    let preview = Preview::administered(&json!({}));
    for (id, code, tier, status, error) in [
        (
            "bob",
            &preview.bob,
            "plus",
            StatusCode::FORBIDDEN,
            "Only for administrators.",
        ),
        (
            "bob",
            &preview.alice,
            "gold",
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid plan.",
        ),
        (
            "nobody",
            &preview.alice,
            "plus",
            StatusCode::NOT_FOUND,
            "Account not found.",
        ),
    ] {
        assert_eq!(
            preview.choose(id, code, tier, status).await,
            json!({"error":error})
        );
    }
    let bob = preview.get("/api/me", &preview.bob, StatusCode::OK).await;
    assert_eq!(bob["tier"], "free");
}
