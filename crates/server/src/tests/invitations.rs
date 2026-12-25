use std::fs;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};

use super::Preview;
use super::storage::ONE;

const ACCOUNTS: &str = "/api/admin/accounts";

/// Everybody in these tests signs up with the address same@example.test.
fn with_sign_in() -> Preview {
    Preview::administered(&json!({
        "workos":{"clientId":"client_preview"}, "signUp":"approval",
        "storage":{"totalBytes":40960,"accountBytes":8192}
    }))
}

impl Preview {
    async fn change_invited(
        &self,
        method: &str,
        path: &str,
        code: &str,
        body: &Value,
        status: StatusCode,
    ) -> Value {
        let request = Request::builder()
            .method(method)
            .uri(format!("{ACCOUNTS}{path}"))
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        self.api(request, status).await
    }

    async fn invite(&self, email: &str, storage_bytes: u64, status: StatusCode) -> Value {
        let body = json!({"email":email,"storageBytes":storage_bytes});
        self.change_invited("POST", "", &self.alice, &body, status)
            .await
    }

    async fn uninvite(&self, email: &str, status: StatusCode) -> Value {
        let path = format!("/invited/{email}");
        self.change_invited("DELETE", &path, &self.alice, &Value::Null, status)
            .await
    }

    async fn register(&self) -> Value {
        self.get(ACCOUNTS, &self.alice, StatusCode::OK).await
    }
}

#[tokio::test]
async fn an_invited_address_gets_an_active_account_at_its_first_sign_in() {
    let mut preview = with_sign_in();
    let register = preview
        .invite("Same@Example.Test", 12288, StatusCode::OK)
        .await;
    assert_eq!(
        register["invited"],
        json!([{"email":"same@example.test","storageBytes":12288}])
    );
    // Alice and Bob have 8,192 bytes each.
    assert_eq!(register["assignedBytes"], 28672);

    preview.configure(&json!({}));
    assert_eq!(preview.register().await, register);
    let browser = preview.login("One").await;
    assert_eq!(
        preview.api(browser.get("/api/me"), StatusCode::OK).await,
        json!({"id":ONE,"name":"Alice","email":"same@example.test","state":"active",
            "storageBytes":12288,"usedBytes":0,"administrator":false,"tier":"free",
            "collections":[]})
    );
    let register = preview.register().await;
    assert_eq!(register["invited"], json!([]));
    assert_eq!(register["assignedBytes"], 28672);

    preview.configure(&json!({}));
    assert_eq!(preview.register().await, register);

    // A stop during the first sign-in can leave the address on the list.
    let list = preview
        .directory
        .path()
        .join("config.json.analyses/invited.json");
    fs::write(
        list,
        r#"[{"email":"same@example.test","storageBytes":12288}]"#,
    )
    .unwrap();
    preview.configure(&json!({}));
    assert_eq!(preview.register().await, register);
}

#[tokio::test]
async fn the_register_follows_every_first_sign_in() {
    let preview = with_sign_in();
    preview
        .invite("same@example.test", 12288, StatusCode::OK)
        .await;
    let list = preview
        .directory
        .path()
        .join("config.json.analyses/invited.json");
    fs::remove_file(&list).unwrap();
    fs::create_dir(&list).unwrap();
    let attempt = preview.start().await;
    preview
        .reject(attempt.callback("One"), "/?login=failed")
        .await;
    let register = preview.register().await;
    let ids: Vec<_> = register["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|account| account["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["alice", "bob", ONE]);
    assert_eq!(register["accounts"][2]["state"], "active");
}

#[tokio::test]
async fn other_addresses_and_removed_ones_still_wait() {
    let preview = with_sign_in();
    preview
        .invite("other@example.test", 4096, StatusCode::OK)
        .await;
    preview
        .invite("same@example.test", 4096, StatusCode::OK)
        .await;
    let register = preview.uninvite("same@example.test", StatusCode::OK).await;
    assert_eq!(
        register["invited"],
        json!([{"email":"other@example.test","storageBytes":4096}])
    );
    assert_eq!(register["assignedBytes"], 20480);
    preview
        .uninvite("same@example.test", StatusCode::NOT_FOUND)
        .await;

    let browser = preview.login("One").await;
    let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["state"], "waiting");
}

#[tokio::test]
async fn an_invitation_needs_a_confirmed_address() {
    let preview = with_sign_in();
    let register = preview
        .invite("same@example.test", 4096, StatusCode::OK)
        .await;
    let attempt = preview.start().await;
    preview
        .reject(attempt.callback("Unconfirmed"), "/?login=denied")
        .await;
    assert_eq!(preview.register().await, register);
}

#[tokio::test]
async fn an_address_is_invited_once_and_never_beside_its_account() {
    let preview = with_sign_in();
    let taken = json!({"error":"This address already has an account or is already on the list."});
    preview.invite("new@example.test", 0, StatusCode::OK).await;
    assert_eq!(
        preview
            .invite("NEW@example.test", 0, StatusCode::CONFLICT)
            .await,
        taken
    );
    preview.login("One").await;
    assert_eq!(
        preview
            .invite("Same@example.test", 0, StatusCode::CONFLICT)
            .await,
        taken
    );
    for email in ["Kim@example.test", "\u{212a}im@example.test"] {
        preview.invite(email, 0, StatusCode::OK).await;
    }
    assert_eq!(
        preview.register().await["invited"],
        json!([
            {"email":"new@example.test","storageBytes":0},
            {"email":"kim@example.test","storageBytes":0},
            {"email":"\u{212a}im@example.test","storageBytes":0}
        ])
    );
}

#[tokio::test]
async fn invited_storage_counts_towards_the_total() {
    let preview = with_sign_in();
    let full = json!({"error":"The server does not have this much storage left to give."});
    assert_eq!(
        preview
            .invite("new@example.test", 24577, StatusCode::CONFLICT)
            .await,
        full
    );
    preview
        .invite("new@example.test", 24576, StatusCode::OK)
        .await;
    assert_eq!(
        preview
            .invite("more@example.test", 1, StatusCode::CONFLICT)
            .await,
        full
    );
    let standing = json!({"state":"active","storageBytes":8193});
    assert_eq!(
        preview
            .change_invited(
                "PUT",
                "/bob",
                &preview.alice,
                &standing,
                StatusCode::CONFLICT
            )
            .await,
        full
    );
}

#[tokio::test]
async fn only_an_administrator_invites_and_only_a_plain_address() {
    let preview = with_sign_in();
    let body = json!({"email":"new@example.test","storageBytes":0});
    for (method, path) in [("POST", ""), ("DELETE", "/invited/new@example.test")] {
        assert_eq!(
            preview
                .change_invited(method, path, &preview.bob, &body, StatusCode::FORBIDDEN)
                .await,
            json!({"error":"Only for administrators."})
        );
    }
    for email in [
        "",
        "new",
        "@example.test",
        "new@",
        "a@b@c",
        "new @example.test",
    ] {
        assert_eq!(
            preview.invite(email, 0, StatusCode::BAD_REQUEST).await,
            json!({"error":"Enter an email address."})
        );
    }
    let unknown = json!({"email":"new@example.test","storageBytes":0,"state":"active"});
    preview
        .change_invited(
            "POST",
            "",
            &preview.alice,
            &unknown,
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
    assert_eq!(preview.register().await["invited"], json!([]));
}

#[tokio::test]
async fn the_log_names_invited_and_removed_addresses() {
    let preview = with_sign_in();
    preview
        .invite("New@example.test", 4096, StatusCode::OK)
        .await;
    preview.uninvite("new@example.test", StatusCode::OK).await;
    let log = preview
        .get("/api/admin/log", &preview.alice, StatusCode::OK)
        .await;
    let [removed, invited] = [&log["entries"][0]["time"], &log["entries"][1]["time"]];
    assert_eq!(
        log["entries"],
        json!([
            {"time":removed,"by":"alice","kind":"uninvited","email":"new@example.test"},
            {"time":invited,"by":"alice","kind":"invited","email":"new@example.test",
                "storageBytes":4096}
        ])
    );
}

#[test]
fn a_damaged_list_of_invited_addresses_stops_the_start() {
    let preview = with_sign_in();
    let path = preview.directory.path().join("config.json");
    let folder = preview.directory.path().join("config.json.analyses");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("invited.json"), "[{").unwrap();
    let error = super::router(&path, None).unwrap_err().to_string();
    assert!(error.starts_with("Cannot read the accounts: "), "{error}");
}
